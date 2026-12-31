import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionFiles } from '../../state';
import { CHATGPT_CLIENT_ID, CHATGPT_REDIRECT_URI, CLAUDE_REDIRECT_URI, createOAuth, type OAuth } from './routes';
import { openGrantStore, type GrantStore } from './store';

const PUBLIC = 'https://nook.example.ts.net';
const RESOURCE = `${PUBLIC}/mcp`;
// RFC 7636 Appendix B.
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const SESSION = { harness: 'codex' as const, sessionId: 's1' };

let root: string;
let dir: string;
let now: number;
let counter: number;
let store: GrantStore;
let oauth: OAuth;
const clock = () => now;
const random = (bytes: number) => Buffer.alloc(bytes, ++counter);

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-oauth-'));
  dir = sessionFiles('codex', 's1', { XDG_STATE_HOME: root }).dir;
  now = Date.parse('2026-12-14T00:00:00Z');
  counter = 0;
  store = openGrantStore({ sessionDir: dir, clock, random });
  oauth = createOAuth({ store, publicUrl: PUBLIC, session: SESSION });
});
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

const authorizeQuery = (overrides: Record<string, string | null> = {}): string => {
  const query = new URLSearchParams();
  const values: Record<string, string | null> = { response_type: 'code', client_id: CHATGPT_CLIENT_ID, redirect_uri: CHATGPT_REDIRECT_URI,
    state: 's1', code_challenge: CHALLENGE, code_challenge_method: 'S256', resource: RESOURCE, scope: 'khala offline_access', ...overrides };
  for (const [key, value] of Object.entries(values)) if (value !== null) query.set(key, value);
  return `${PUBLIC}/authorize?${query}`;
};
const get = (url: string) => oauth.routes.authorize(new Request(url));
const form = (url: string, body: Record<string, string>, cookie?: string) => new Request(url, {
  method: 'POST', body: new URLSearchParams(body), headers: cookie ? { cookie } : {} });

async function startConsent(): Promise<{ nonce: string; cookie: string; page: Response }> {
  const page = await get(authorizeQuery());
  expect(page.status).toBe(200);
  const html = await page.clone().text();
  const nonce = /name="nonce" value="([^"]+)"/.exec(html)?.[1] ?? '';
  const cookie = (page.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return { nonce, cookie, page };
}
async function getCode(): Promise<string> {
  const pairing = await store.createPairingCode();
  const { nonce, cookie } = await startConsent();
  const redirect = await oauth.routes.authorize(form(`${PUBLIC}/authorize`, { nonce, pairing }, cookie));
  expect(redirect.status).toBe(302);
  return new URL(redirect.headers.get('location') ?? '').searchParams.get('code') ?? '';
}
const token = (body: Record<string, string>) => oauth.routes.token(form(`${PUBLIC}/token`, body));
const exchange = (code: string, overrides: Record<string, string> = {}) => token({ grant_type: 'authorization_code', code,
  code_verifier: VERIFIER, client_id: CHATGPT_CLIENT_ID, redirect_uri: CHATGPT_REDIRECT_URI, resource: RESOURCE, ...overrides });
const refresh = (refreshToken: string) => token({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CHATGPT_CLIENT_ID });
type Tokens = { access_token: string; refresh_token: string; token_type: string; expires_in: number; scope: string };

it('runs the worked example end to end without logging', async () => {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(name => vi.spyOn(console, name).mockImplementation(() => undefined));
  const stderr = vi.spyOn(process.stderr, 'write');
  const pairing = await store.createPairingCode();
  expect(pairing).toMatch(/^[A-Z2-7]{10}$/);
  const { nonce, cookie, page } = await startConsent();
  expect(page.headers.get('content-security-policy')).toBe("default-src 'none'; form-action 'self' https://chatgpt.com; frame-ancestors 'none'");
  expect(page.headers.get('set-cookie')).toMatch(/^__Host-khala_consent=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Strict/);
  const redirect = await oauth.routes.authorize(form(`${PUBLIC}/authorize`, { nonce, pairing: pairing.toLowerCase() }, cookie));
  expect(redirect.status).toBe(302);
  const location = new URL(redirect.headers.get('location') ?? '');
  expect(`${location.origin}${location.pathname}`).toBe(CHATGPT_REDIRECT_URI);
  expect(location.searchParams.get('state')).toBe('s1');
  expect(location.searchParams.get('iss')).toBe(PUBLIC);
  const response = await exchange(location.searchParams.get('code') ?? '');
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const tokens = await response.json() as Tokens;
  expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 600, scope: 'khala offline_access' });
  expect(tokens.access_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const verified = await oauth.verify(tokens.access_token);
  expect(verified).toEqual({ grantId: expect.stringMatching(/^g_/), session: SESSION });
  const rotated = await refresh(tokens.refresh_token);
  expect(rotated.status).toBe(200);
  const next = await rotated.json() as Tokens;
  expect(next.refresh_token).not.toBe(tokens.refresh_token);
  expect(await oauth.verify(next.access_token)).toEqual(verified);
  for (const spy of [...spies, stderr]) expect(spy).not.toHaveBeenCalled();
});

it('serves RFC 9728 and RFC 8414 metadata', async () => {
  const prm = await (await oauth.routes.protectedResource(new Request(`${PUBLIC}/.well-known/oauth-protected-resource`))).json();
  expect(prm).toEqual({ resource: RESOURCE, authorization_servers: [PUBLIC], scopes_supported: ['khala'], bearer_methods_supported: ['header'] });
  const as = await (await oauth.routes.authServerMetadata(new Request(`${PUBLIC}/.well-known/oauth-authorization-server`))).json();
  expect(as).toMatchObject({ issuer: PUBLIC, authorization_endpoint: `${PUBLIC}/authorize`, token_endpoint: `${PUBLIC}/token`,
    code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true, scopes_supported: ['khala', 'offline_access'],
    grant_types_supported: ['authorization_code', 'refresh_token'] });
  expect(as).not.toHaveProperty('registration_endpoint');
});

it.each([
  ['unknown client', { client_id: 'https://evil.example/client.json' }],
  ['redirect mismatch', { redirect_uri: 'https://evil.example/cb' }],
  ['missing PKCE', { code_challenge: null, code_challenge_method: null }],
  ['plain PKCE', { code_challenge_method: 'plain', code_challenge: VERIFIER }],
  ['wrong resource', { resource: 'https://other.example/mcp' }],
  ['missing resource', { resource: null }],
  ['wrong response type', { response_type: 'token' }],
  ['unknown scope', { scope: 'khala admin' }],
])('refuses /authorize with %s on an error page, never redirecting', async (_name, overrides) => {
  const response = await get(authorizeQuery(overrides));
  expect(response.status).toBe(400);
  expect(response.headers.get('location')).toBeNull();
  expect(response.headers.get('set-cookie')).toBeNull();
  expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
});

it('refuses a repeated parameter', async () => {
  expect((await get(`${authorizeQuery()}&client_id=x`)).status).toBe(400);
});

it('echoes none of the request parameters on the consent page', async () => {
  const marker = 'zz<script>"marker';
  const response = await get(authorizeQuery({ state: marker }));
  const html = await response.text();
  for (const value of [marker, 'zz', CHALLENGE, CHATGPT_REDIRECT_URI, CHATGPT_CLIENT_ID, RESOURCE]) expect(html).not.toContain(value);
});

it('burns the pairing code after five wrong tries', async () => {
  const pairing = await store.createPairingCode();
  const { nonce, cookie } = await startConsent();
  for (let attempt = 0; attempt < 5; attempt++) {
    const wrong = await oauth.routes.authorize(form(`${PUBLIC}/authorize`, { nonce, pairing: 'AAAAAAAAAA' }, cookie));
    expect(wrong.status).toBe(400);
    expect(wrong.headers.get('location')).toBeNull();
  }
  const burned = await oauth.routes.authorize(form(`${PUBLIC}/authorize`, { nonce, pairing }, cookie));
  expect(burned.status).toBe(400);
  expect(burned.headers.get('location')).toBeNull();
});

it('refuses an expired pairing code', async () => {
  const pairing = await store.createPairingCode();
  const { nonce, cookie } = await startConsent();
  now += 10 * 60_000 + 1;
  const response = await oauth.routes.authorize(form(`${PUBLIC}/authorize`, { nonce, pairing }, cookie));
  expect(response.headers.get('location')).toBeNull();
});

it('refuses a consent POST without the matching cookie or nonce', async () => {
  const pairing = await store.createPairingCode();
  const { nonce, cookie } = await startConsent();
  expect((await oauth.routes.authorize(form(`${PUBLIC}/authorize`, { nonce, pairing }))).status).toBe(400);
  expect((await oauth.routes.authorize(form(`${PUBLIC}/authorize`, { nonce, pairing }, '__Host-khala_consent=forged'))).status).toBe(400);
  expect((await oauth.routes.authorize(form(`${PUBLIC}/authorize`, { nonce: 'other', pairing }, cookie))).status).toBe(400);
  // The code was not spent by the refused posts.
  expect((await oauth.routes.authorize(form(`${PUBLIC}/authorize`, { nonce, pairing }, cookie))).status).toBe(302);
});

it('refuses a reused authorization code and revokes what it issued', async () => {
  const code = await getCode();
  const first = await exchange(code);
  const tokens = await first.json() as Tokens;
  const again = await exchange(code);
  expect(again.status).toBe(400);
  expect(await again.json()).toEqual({ error: 'invalid_grant' });
  expect(await oauth.verify(tokens.access_token)).toBeNull();
});

it('refuses an expired authorization code', async () => {
  const code = await getCode();
  now += 60_001;
  expect(await (await exchange(code)).json()).toEqual({ error: 'invalid_grant' });
});

it.each([
  ['client_id', { client_id: 'https://evil.example/client.json' }, 401, 'invalid_client'],
  ['redirect_uri', { redirect_uri: 'https://evil.example/cb' }, 400, 'invalid_grant'],
  ['resource', { resource: 'https://other.example/mcp' }, 400, 'invalid_grant'],
  ['code_verifier', { code_verifier: 'x'.repeat(43) }, 400, 'invalid_grant'],
])('refuses /token with a mismatched %s', async (_name, overrides, status, error) => {
  const response = await exchange(await getCode(), overrides);
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error });
});

it('expires access tokens after ten minutes', async () => {
  const tokens = await (await exchange(await getCode())).json() as Tokens;
  now += 600_000 - 1;
  expect(await oauth.verify(tokens.access_token)).not.toBeNull();
  now += 2;
  expect(await oauth.verify(tokens.access_token)).toBeNull();
});

it('revokes the grant when a rotated refresh token is reused', async () => {
  const tokens = await (await exchange(await getCode())).json() as Tokens;
  const next = await (await refresh(tokens.refresh_token)).json() as Tokens;
  expect(await oauth.verify(next.access_token)).not.toBeNull();
  const replay = await refresh(tokens.refresh_token);
  expect(await replay.json()).toEqual({ error: 'invalid_grant' });
  expect(await oauth.verify(next.access_token)).toBeNull();
  expect(await (await refresh(next.refresh_token)).json()).toEqual({ error: 'invalid_grant' });
});

it('lets a revoke from a second store instance win over an interleaved refresh', async () => {
  const tokens = await (await exchange(await getCode())).json() as Tokens;
  const cli = openGrantStore({ sessionDir: dir, clock, random });
  const [refreshed, revoked] = await Promise.all([refresh(tokens.refresh_token), cli.revokeGrants('all')]);
  expect(revoked).toBe(1);
  const body = await refreshed.json() as Tokens | { error: string };
  if ('access_token' in body) {
    expect(await oauth.verify(body.access_token)).toBeNull();
    expect(await (await refresh(body.refresh_token)).json()).toEqual({ error: 'invalid_grant' });
  }
  expect(await oauth.verify(tokens.access_token)).toBeNull();
  expect(await cli.listGrants()).toEqual([expect.objectContaining({ revoked: true, clientId: CHATGPT_CLIENT_ID })]);
});

it('revokes through RFC 7009 and always answers 200', async () => {
  const tokens = await (await exchange(await getCode())).json() as Tokens;
  const revoke = (body: Record<string, string>) => oauth.routes.revoke(form(`${PUBLIC}/revoke`, body));
  expect((await revoke({ token: 'unknown' })).status).toBe(200);
  expect(await oauth.verify(tokens.access_token)).not.toBeNull();
  expect((await revoke({ token: tokens.refresh_token, token_type_hint: 'refresh_token' })).status).toBe(200);
  expect(await oauth.verify(tokens.access_token)).toBeNull();
});

it('refuses tokens bound to another session or resource', async () => {
  const tokens = await (await exchange(await getCode())).json() as Tokens;
  const otherSession = createOAuth({ store, publicUrl: PUBLIC, session: { harness: 'codex', sessionId: 's2' } });
  expect(await otherSession.verify(tokens.access_token)).toBeNull();
  const otherHost = createOAuth({ store, publicUrl: 'https://other.example.ts.net', session: SESSION });
  expect(await otherHost.verify(tokens.access_token)).toBeNull();
  expect(() => createOAuth({ store, publicUrl: 'http://nook.local', session: SESSION })).toThrow();
});

describe('Claude (claude.ai CIMD client)', () => {
  const CLAUDE_ID = 'https://claude.ai/oauth/mcp-client-metadata';
  let doc: Record<string, unknown>;
  let fetchDoc: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    doc = { client_id: CLAUDE_ID, client_name: 'Claude', redirect_uris: [CLAUDE_REDIRECT_URI], token_endpoint_auth_method: 'none' };
    fetchDoc = vi.fn(async () => new Response(JSON.stringify(doc), { headers: { 'content-type': 'application/json' } }));
    oauth = createOAuth({ store, publicUrl: PUBLIC, session: SESSION, fetch: fetchDoc as typeof fetch });
  });
  const claude = (overrides: Record<string, string | null> = {}) => get(authorizeQuery({ client_id: CLAUDE_ID, redirect_uri: CLAUDE_REDIRECT_URI, ...overrides }));

  it('runs authorize, consent, token and refresh end to end', async () => {
    const pairing = await store.createPairingCode();
    const page = await claude();
    expect(page.status).toBe(200);
    const html = await page.clone().text();
    expect(html).toContain('Connect Claude to Khala');
    expect(fetchDoc).toHaveBeenCalledWith(CLAUDE_ID, expect.objectContaining({ redirect: 'error' }));
    const nonce = /name="nonce" value="([^"]+)"/.exec(html)?.[1] ?? '';
    const cookie = (page.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const redirect = await oauth.routes.authorize(form(`${PUBLIC}/authorize`, { nonce, pairing }, cookie));
    const location = new URL(redirect.headers.get('location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe(CLAUDE_REDIRECT_URI);
    const code = location.searchParams.get('code') ?? '';
    // A code issued to Claude cannot be redeemed as ChatGPT.
    expect(await (await exchange(code, { client_id: CHATGPT_CLIENT_ID })).json()).toEqual({ error: 'invalid_grant' });
    const tokens = await (await exchange(code, { client_id: CLAUDE_ID, redirect_uri: CLAUDE_REDIRECT_URI })).json() as Tokens;
    expect(await oauth.verify(tokens.access_token)).not.toBeNull();
    const rotated = await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLAUDE_ID });
    const next = await rotated.json() as Tokens;
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    const dead = await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLAUDE_ID });
    expect(await dead.json()).toEqual({ error: 'invalid_grant' });
    expect(await store.listGrants()).toEqual([expect.objectContaining({ clientId: CLAUDE_ID })]);
  });

  it.each([
    ['another host', { client_id: 'https://claude.ai.evil.example/oauth/mcp-client-metadata' }],
    ['http', { client_id: 'http://claude.ai/oauth/mcp-client-metadata' }],
    ['userinfo', { client_id: 'https://x@claude.ai/oauth/mcp-client-metadata' }],
    ['another redirect', { redirect_uri: 'https://claude.ai/other' }],
    ['ChatGPT redirect', { redirect_uri: CHATGPT_REDIRECT_URI }],
  ])('refuses %s', async (_name, overrides) => {
    expect((await claude(overrides)).status).toBe(400);
  });

  it.each([
    ['a mismatched document client_id', () => { doc.client_id = 'https://claude.ai/other'; }],
    ['a document without the redirect', () => { doc.redirect_uris = ['https://claude.ai/other']; }],
    ['a failed fetch', () => { fetchDoc.mockRejectedValue(new TypeError('redirect')); }],
    ['an oversized document', () => { doc.padding = 'x'.repeat(20_000); }],
  ])('refuses %s', async (_name, change) => {
    change();
    const response = await claude();
    expect(response.status).toBe(400);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('refuses a Claude-shaped client at /token unless it holds the code', async () => {
    const code = await getCode(); // a ChatGPT code
    expect(await (await exchange(code, { client_id: CLAUDE_ID, redirect_uri: CLAUDE_REDIRECT_URI })).json()).toEqual({ error: 'invalid_grant' });
    expect((await exchange(code)).status).toBe(200);
  });
});

it('rate-limits /token per client within a fixed window', async () => {
  const statuses: number[] = [];
  for (let attempt = 0; attempt < 121; attempt++) statuses.push((await refresh('nope')).status);
  expect(statuses.slice(0, 120).every(status => status === 400)).toBe(true);
  expect(statuses[120]).toBe(429);
  now += 60_000;
  expect((await refresh('nope')).status).toBe(400);
});
