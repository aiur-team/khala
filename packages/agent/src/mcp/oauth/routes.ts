// Embedded OAuth 2.1 authorization server for `khala mcp --http` (RM-04).
// Pure Fetch-API handlers: RM-05 owns the HTTP door (host, origin, body size) and mounts them.
// Nothing here logs: requests carry codes and tokens.
import { createHash } from 'node:crypto';
import { consentPage, CONSENT_COOKIE, errorPage, type ClientName } from './consent';
import { ACCESS_TTL_MS, hashSecret, safeEqual, type Clock, type GrantSession, type GrantStore } from './store';

export const CHATGPT_CLIENT_ID = 'https://chatgpt.com/oauth/client.json';
export const CHATGPT_REDIRECT_URI = 'https://chatgpt.com/connector_platform_oauth_redirect';
// claude.ai custom connectors identify by a Client ID Metadata Document (CIMD) hosted on claude.ai.
// Only that origin is trusted; arbitrary CIMD hosts are refused.
export const CLAUDE_ORIGIN = 'https://claude.ai';
export const CLAUDE_REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';
const CIMD_TIMEOUT_MS = 5_000;
const CIMD_MAX_BYTES = 16_384;
const CIMD_TTL_MS = 5 * 60_000;
const CODE_TTL_MS = 60_000;
const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 100;
const SCOPES = ['khala', 'offline_access'];
// Fixed one-minute windows. Per-IP keys are useless behind a tunnel: everything arrives from 127.0.0.1.
const WINDOW_MS = 60_000;
const LIMITS = { global: 600, client: 120, grant: 30 };

export type OAuthHandler = (request: Request) => Promise<Response>;
export type OAuth = {
  routes: { protectedResource: OAuthHandler; authServerMetadata: OAuthHandler; authorize: OAuthHandler; token: OAuthHandler; revoke: OAuthHandler };
  verify(bearer: string): Promise<{ grantId: string; session: GrantSession } | null>;
};
type Client = { id: string; name: ClientName; redirectUri: string };
type Pending = { client: Client; state: string | null; scope: string; challenge: string; cookie: string; expiresAt: number };
type Code = { client: Client; scope: string; challenge: string; expiresAt: number; used: boolean; grantId?: string };

/** Which known client a client_id names, before any fetch: ChatGPT's fixed id, or a canonical https://claude.ai/ URL. */
export function clientKind(clientId: string | undefined): 'chatgpt' | 'claude' | null {
  if (clientId === CHATGPT_CLIENT_ID) return 'chatgpt';
  if (clientId === undefined || !URL.canParse(clientId)) return null;
  const url = new URL(clientId);
  return url.origin === CLAUDE_ORIGIN && url.href === clientId && !url.username && !url.password && !url.hash
    && url.pathname !== '/' ? 'claude' : null;
}

export function createLimiter(clock: Clock) {
  const windows = new Map<string, { start: number; count: number }>();
  return (key: string, max: number): boolean => {
    const now = clock();
    const window = windows.get(key);
    if (!window || now - window.start >= WINDOW_MS) { windows.set(key, { start: now, count: 1 }); return true; }
    window.count += 1;
    return window.count <= max;
  };
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', pragma: 'no-cache' } });
const oauthError = (error: string, status = 400): Response => json({ error }, status);
/** RFC 6749 §3.1: a parameter sent more than once is an error, so duplicates read as absent-and-invalid. */
function params(search: URLSearchParams): Map<string, string> | null {
  const out = new Map<string, string>();
  for (const [key, value] of search) { if (out.has(key)) return null; out.set(key, value); }
  return out;
}
const formParams = async (request: Request): Promise<Map<string, string> | null> => params(new URLSearchParams(await request.text()));
function cookieValue(request: Request): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === CONSENT_COOKIE) return rest.join('=');
  }
  return null;
}
const s256 = (verifier: string): string => createHash('sha256').update(verifier).digest('base64url');

export function createOAuth({ store, publicUrl, session, fetch: fetchDocument = globalThis.fetch }:
  { store: GrantStore; publicUrl: string; session: GrantSession; fetch?: typeof globalThis.fetch }): OAuth {
  const issuer = publicUrl.replace(/\/+$/, '');
  if (new URL(issuer).protocol !== 'https:') throw new Error('public URL must be https');
  const resource = `${issuer}/mcp`;
  const clock = store.clock;
  const secret = (): string => store.random(32).toString('base64url');
  const allow = createLimiter(clock);
  const clientKey = (clientId: string | undefined): string => `client:${clientKind(clientId) ?? 'other'}`;
  const documents = new Map<string, { redirectUris: string[]; expiresAt: number }>();
  /** Fetches a claude.ai CIMD (no redirects, short timeout, size cap) and returns its redirect_uris if it names itself. */
  async function claudeRedirectUris(clientId: string): Promise<string[] | null> {
    const cached = documents.get(clientId);
    if (cached && cached.expiresAt > clock()) return cached.redirectUris;
    try {
      const response = await fetchDocument(clientId, { redirect: 'error', signal: AbortSignal.timeout(CIMD_TIMEOUT_MS), headers: { accept: 'application/json' } });
      if (!response.ok || Number(response.headers.get('content-length') ?? 0) > CIMD_MAX_BYTES) return null;
      // ponytail: the cap is checked after reading; fine for the one trusted origin, stream-cap it if more hosts are added.
      const text = await response.text();
      if (text.length > CIMD_MAX_BYTES) return null;
      const doc = JSON.parse(text) as { client_id?: unknown; redirect_uris?: unknown };
      if (doc.client_id !== clientId || !Array.isArray(doc.redirect_uris)) return null;
      const redirectUris = doc.redirect_uris.filter((uri): uri is string => typeof uri === 'string');
      if (documents.size >= 16) documents.clear();
      documents.set(clientId, { redirectUris, expiresAt: clock() + CIMD_TTL_MS });
      return redirectUris;
    } catch {
      return null;
    }
  }
  /** The client for an /authorize request, or why it is refused. */
  async function resolveClient(clientId: string | undefined, redirectUri: string | undefined): Promise<Client | 'client' | 'redirect'> {
    const kind = clientKind(clientId);
    if (kind === 'chatgpt') return redirectUri === CHATGPT_REDIRECT_URI ? { id: CHATGPT_CLIENT_ID, name: 'ChatGPT', redirectUri } : 'redirect';
    if (kind === null) return 'client';
    if (redirectUri !== CLAUDE_REDIRECT_URI) return 'redirect';
    const allowed = await claudeRedirectUris(clientId!);
    if (allowed === null) return 'client';
    return allowed.includes(redirectUri) ? { id: clientId!, name: 'Claude', redirectUri } : 'redirect';
  }
  const pending = new Map<string, Pending>();
  const codes = new Map<string, Code>();
  const prune = (): void => {
    const now = clock();
    for (const [key, value] of pending) if (value.expiresAt <= now) pending.delete(key);
    for (const [key, value] of codes) if (value.expiresAt <= now) codes.delete(key);
  };
  const method = (request: Request, expected: string): boolean => request.method.toUpperCase() === expected;

  async function authorizeGet(request: Request): Promise<Response> {
    const query = params(new URL(request.url).searchParams);
    if (!query) return errorPage('The request repeats a parameter.');
    const clientId = query.get('client_id');
    if (!allow(clientKey(clientId), LIMITS.client)) return errorPage('Too many requests. Wait a minute and try again.', 429);
    const client = await resolveClient(clientId, query.get('redirect_uri'));
    if (client === 'client') return errorPage('This client is not allowed to connect.');
    if (client === 'redirect') return errorPage('The redirect address is not allowed.');
    if (query.get('response_type') !== 'code') return errorPage('Only the authorization code flow is supported.');
    const challenge = query.get('code_challenge') ?? '';
    if (query.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return errorPage('PKCE with S256 is required.');
    if (query.get('resource') !== resource) return errorPage('The resource does not name this server.');
    const requested = (query.get('scope') ?? '').split(' ').filter(Boolean);
    if (requested.some(scope => !SCOPES.includes(scope))) return errorPage('The requested scope is not supported.');
    const state = query.get('state') ?? null;
    if (state !== null && state.length > 1024) return errorPage('The state parameter is too long.');
    prune();
    if (pending.size >= MAX_PENDING) return errorPage('Too many pending requests. Wait and try again.', 429);
    const nonce = secret();
    const cookie = secret();
    const scope = SCOPES.filter(name => name === 'khala' || requested.includes(name)).join(' ');
    pending.set(nonce, { client, state, scope, challenge, cookie, expiresAt: clock() + PENDING_TTL_MS });
    return consentPage({ nonce, cookie, sessionId: session.sessionId, client: client.name });
  }

  async function authorizePost(request: Request): Promise<Response> {
    const form = await formParams(request);
    prune();
    const nonce = form?.get('nonce') ?? '';
    const request_ = pending.get(nonce);
    if (!allow(clientKey(request_?.client.id), LIMITS.client)) return errorPage('Too many requests. Wait a minute and try again.', 429);
    const cookie = cookieValue(request);
    if (!request_ || cookie === null || !safeEqual(cookie, request_.cookie)) return errorPage('This sign-in page expired. Start again from your AI app.');
    const { client } = request_;
    const result = await store.consumePairingCode(form?.get('pairing') ?? '');
    if (result === 'wrong') return consentPage({ nonce, sessionId: session.sessionId, wrongCode: true, client: client.name });
    pending.delete(nonce);
    if (result === 'none') return errorPage(`No pairing code is active. Run khala mcp grant again, then start again from ${client.name}.`);
    const code = secret();
    codes.set(hashSecret(code), { client, scope: request_.scope, challenge: request_.challenge, expiresAt: clock() + CODE_TTL_MS, used: false });
    const target = new URL(client.redirectUri);
    target.searchParams.set('code', code);
    if (request_.state !== null) target.searchParams.set('state', request_.state);
    target.searchParams.set('iss', issuer);
    return new Response(null, { status: 302, headers: { location: target.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  }

  async function exchangeCode(form: Map<string, string>): Promise<Response> {
    const code = codes.get(hashSecret(form.get('code') ?? ''));
    if (!code || code.expiresAt <= clock() || form.get('client_id') !== code.client.id
      || form.get('redirect_uri') !== code.client.redirectUri || form.get('resource') !== resource) return oauthError('invalid_grant');
    if (code.used) {
      // RFC 6749 §4.1.2: a replayed code revokes what it already issued.
      if (code.grantId) await store.revokeGrants(code.grantId);
      return oauthError('invalid_grant');
    }
    code.used = true; // burned by any attempt, so a wrong verifier cannot be retried
    const verifier = form.get('code_verifier') ?? '';
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !safeEqual(s256(verifier), code.challenge)) return oauthError('invalid_grant');
    const issued = await store.issueGrant({ clientId: code.client.id, session, resource, scope: code.scope });
    code.grantId = issued.grantId;
    return tokenResponse(issued);
  }
  const tokenResponse = (issued: { accessToken: string; refreshToken: string; scope: string }): Response => json({
    access_token: issued.accessToken, refresh_token: issued.refreshToken, token_type: 'Bearer',
    expires_in: ACCESS_TTL_MS / 1000, scope: issued.scope });

  return {
    routes: {
      async protectedResource(request) {
        if (!method(request, 'GET')) return oauthError('invalid_request', 405);
        return json({ resource, authorization_servers: [issuer], scopes_supported: ['khala'], bearer_methods_supported: ['header'] });
      },
      async authServerMetadata(request) {
        if (!method(request, 'GET')) return oauthError('invalid_request', 405);
        return json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          revocation_endpoint: `${issuer}/revoke`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          revocation_endpoint_auth_methods_supported: ['none'],
          client_id_metadata_document_supported: true,
          authorization_response_iss_parameter_supported: true,
          scopes_supported: SCOPES,
        });
      },
      async authorize(request) {
        if (!allow('global', LIMITS.global)) return errorPage('Too many requests. Wait a minute and try again.', 429);
        if (method(request, 'GET')) return authorizeGet(request);
        if (method(request, 'POST')) return authorizePost(request);
        return errorPage('Method not allowed.', 405);
      },
      async token(request) {
        if (!allow('global', LIMITS.global)) return oauthError('temporarily_unavailable', 429);
        if (!method(request, 'POST')) return oauthError('invalid_request', 405);
        const form = await formParams(request);
        if (!form) return oauthError('invalid_request');
        if (!allow(clientKey(form.get('client_id')), LIMITS.client)) return oauthError('temporarily_unavailable', 429);
        if (clientKind(form.get('client_id')) === null) return oauthError('invalid_client', 401);
        prune();
        const grantType = form.get('grant_type');
        if (grantType === 'authorization_code') return exchangeCode(form);
        if (grantType !== 'refresh_token') return oauthError('unsupported_grant_type');
        if (form.has('resource') && form.get('resource') !== resource) return oauthError('invalid_target');
        const issued = await store.refresh(form.get('refresh_token') ?? '', grantId => allow(`grant:${grantId}`, LIMITS.grant));
        if (issued === 'rate_limited') return oauthError('temporarily_unavailable', 429);
        return issued === 'invalid_grant' ? oauthError('invalid_grant') : tokenResponse(issued);
      },
      async revoke(request) {
        // RFC 7009 §2.2: always 200, whether or not the token was known.
        if (allow('global', LIMITS.global) && method(request, 'POST')) {
          const token = (await formParams(request))?.get('token');
          if (token) await store.revokeToken(token);
        }
        return new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } });
      },
    },
    async verify(bearer) {
      const found = await store.verifyAccess(bearer);
      if (!found || found.resource !== resource || found.session.harness !== session.harness
        || found.session.sessionId !== session.sessionId) return null;
      return { grantId: found.grantId, session: found.session };
    },
  };
}
