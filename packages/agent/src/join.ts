import { type AgentCredentials, type AgentJoinCreated, type AgentJoinFailure } from '@khala/contracts/m1/agent-join';
import { harnessInfo, isHarnessId, type HarnessId } from '@khala/contracts/m1/harness';
import { restartHelper } from './local/lifecycle';
import { validateAgentName } from '@khala/contracts/messaging/agent-names';
import { KhalaClientError } from './client';

export function parseChannelLink(link: string): { origin: string } | null {
  try {
    const url = new URL(link);
    if (link.length > 2048 || url.href !== link || url.username || url.password || url.search || url.hash
      || !/^\/join\/[A-Za-z0-9_-]{8,256}$/u.test(url.pathname)
      || !(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return null;
    return { origin: url.origin };
  } catch { return null; }
}

type JoinSession = { origin: string; joinId: string; pollSecret: string };
type FetchDeps = { fetch?: typeof fetch; env?: NodeJS.ProcessEnv; restartHelper?: (origin: string) => Promise<boolean> };
type PollOptions = FetchDeps & {
  intervalMs?: number; timeoutMs?: number; signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; now?: () => number;
};

function fail(reason: string): never { throw new KhalaClientError('internal_error', reason); }
function expired(reason: string): never { throw new KhalaClientError('join_expired', reason); }
function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function nonempty(value: unknown): value is string { return typeof value === 'string' && value.length > 0; }
function parseUrl(value: unknown): URL | null {
  if (!nonempty(value)) return null;
  try { return new URL(value); } catch { return null; }
}
async function json(response: Response): Promise<Record<string, unknown>> {
  try { return record(await response.json()); } catch { return {}; }
}
function serverCode(body: Record<string, unknown>): unknown {
  return typeof body['error'] === 'string' ? body['error'] : typeof body['code'] === 'string' ? body['code'] : undefined;
}
function gatewayError(status: number, code: unknown): void {
  // Only fixed reasons reach errors, never arbitrary server text or request IDs.
  if (status === 403 && code === 'forbidden_origin') fail('forbidden_origin');
  if (status === 405) fail('method_not_allowed');
  if (status === 413 && code === 'payload_too_large') fail('payload_too_large');
  if (status === 503 && code === 'feature_unavailable') fail('feature_unavailable');
  if (status === 503 && code === 'unavailable') fail('unavailable');
}
async function post(url: URL, origin: string, body: unknown, deps: FetchDeps, pollSecret?: string, extraHeaders: Record<string, string> = {}): Promise<Response> {
  try {
    return await (deps.fetch ?? fetch)(url.href, {
      method: 'POST', headers: { 'content-type': 'application/json', origin,
        ...(pollSecret === undefined ? {} : { authorization: `Bearer ${pollSecret}` }), ...extraHeaders },
      body: JSON.stringify(body),
    });
  } catch (error) { throw networkError(error, origin); }
}
/** Only the fixed system code (ECONNREFUSED, ENOTFOUND, ...) leaves; never the raw message. */
function networkError(error: unknown, origin: string): KhalaClientError {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return new KhalaClientError('network_error', 'network', { detail: 'network',
    ...(typeof cause === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(cause) ? { osCode: cause } : {}),
    remedy: `Check that this machine can reach ${origin}. Behind a proxy, set HTTPS_PROXY (and NO_PROXY) in khala's environment; khala uses them automatically.` });
}

/** Same shape for the Matrix homeserver: only its origin and a fixed system code, found on a nested cause. */
export function homeserverUnreachable(homeserver: string, error: unknown): KhalaClientError {
  let origin = homeserver;
  try { origin = new URL(homeserver).origin; } catch { /* keep as given */ }
  let osCode: string | undefined;
  // matrix-js-sdk wraps fetch's TypeError in a ConnectionError, so walk a few causes.
  for (let cause = error, depth = 0; cause && depth < 4 && osCode === undefined; cause = (cause as { cause?: unknown }).cause, depth++) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(code)) osCode = code;
  }
  return new KhalaClientError('homeserver_unreachable', 'homeserver_unreachable', { detail: origin, ...(osCode ? { osCode } : {}),
    // khala-terminology-allow: "chats" names ChatGPT's and claude.ai's own conversations, not a Khala channel.
    remedy: `This environment cannot reach ${origin}. Allow that host in the sandbox's network policy (Claude Code on the web: Network access Custom, add khala.aiur.team and matrix.khala.aiur.team). If a ChatGPT Dot or claude.ai session cannot reach the homeserver, ask your user to add the remote Khala MCP as a connector (packages/agent/docs/install-chatgpt.md, install-claude-ai.md).` });
}

export async function requestJoin(input: { link: string; harness: HarnessId; label: string; sessionId?: string; rejoinSecret?: string; roomId?: string }, deps: FetchDeps = {}): Promise<AgentJoinCreated & { origin: string }> {
  const parsed = parseChannelLink(input.link);
  if (!parsed) throw new KhalaClientError('invalid_link', 'invalid_link');
  if (!isHarnessId(input.harness)) fail('invalid_harness');
  const label = validateAgentName(input.label);
  if (!label.ok || [...label.name].length > 40) fail('invalid_label');
  const { origin } = parsed;
  const url = new URL('/api/agent/join', origin);
  const base = { link: input.link, harness: input.harness, label: label.name };
  const rejoin = input.sessionId !== undefined && input.rejoinSecret !== undefined;
  let response = await post(url, origin, rejoin ? { ...base, sessionId: input.sessionId, rejoinSecret: input.rejoinSecret } : base, deps);
  let body = await json(response);
  let code = serverCode(body);
  if (response.status === 404 && code === 'link_unavailable' && input.sessionId && input.rejoinSecret && input.roomId) {
    // Never asks to rotate the secret: this session has one secret for all its channels, so a new one from
    // one channel's rejoin would lock it out of the others.
    const rejoinResponse = await post(new URL('/api/agent/rejoin', origin), origin,
      { roomId: input.roomId, harness: input.harness, label: label.name, sessionId: input.sessionId, rejoinSecret: input.rejoinSecret }, deps);
    body = await json(rejoinResponse);
    code = serverCode(body);
    if (rejoinResponse.status === 404 && code === 'rejoin_unavailable') throw new KhalaClientError('link_unavailable', 'reinvite_needed');
    response = rejoinResponse;
  }
  // Release-order compatibility: control planes and machine-wide helpers released before rejoin
  // reject any extra join field with 400 invalid_link, before consuming the link. Retry once with
  // the original three-field body, which costs only the rejoin (a fresh "-N" member). A server that
  // knows rejoin never answers invalid_link to well-formed fields, so this only fires on old servers
  // or a link that the retry rejects again. See compat/join-request-compat.test.ts.
  if (rejoin && response.status === 400 && code === 'invalid_link') {
    response = await post(url, origin, base, deps);
    body = await json(response);
    code = serverCode(body);
  }
  if (response.status === 400 && code === 'invalid_harness') {
    if (new URL(origin).protocol === 'https:') {
      throw new KhalaClientError('update_required', `Khala's hosted service does not accept ${harnessInfo(input.harness).displayName} agents yet. Local channels work now.`);
    }
    if (await (deps.restartHelper ?? (origin => restartHelper(origin, deps.env, deps.fetch ? { fetch: deps.fetch } : {})))(origin)) {
      response = await post(url, origin, rejoin ? { ...base, sessionId: input.sessionId, rejoinSecret: input.rejoinSecret } : base, deps);
      body = await json(response);
      code = serverCode(body);
      if (rejoin && response.status === 400 && code === 'invalid_link') {
        response = await post(url, origin, base, deps);
        body = await json(response);
        code = serverCode(body);
      }
    }
  }
  if (response.status !== 201) {
    if (rejoin && (code === 'rejoin_unavailable' || input.roomId !== undefined && response.status === 404 && code === 'route_not_found')) {
      throw new KhalaClientError('link_unavailable', 'reinvite_needed', { reason: 'reinvite_needed' });
    }
    if (response.status === 400 && code === 'invalid_link') throw new KhalaClientError('invalid_link', 'invalid_link');
    if (response.status === 400 && (code === 'invalid_label' || code === 'invalid_harness')) fail(code);
    if (response.status === 404) {
      if (code === 'link_unavailable') throw new KhalaClientError('link_unavailable', 'link_unavailable');
      fail('route_not_found');
    }
    if (response.status === 429) {
      throw new KhalaClientError('rate_limited', 'rate_limited', { remedy: 'Khala refused this because of too many join attempts from this network or for this channel. The link was not checked and may still work. Wait 10 minutes, then call join once; if it is refused again, wait an hour.' });
    }
    gatewayError(response.status, code);
    fail('protocol');
  }
  const { joinId, pollSecret, confirmUrl, expiresAt } = body;
  const confirm = parseUrl(confirmUrl), homeserver = parseUrl(body['homeserver']);
  if (!nonempty(joinId) || !nonempty(pollSecret) || !nonempty(confirmUrl)
    || !confirm || confirm.origin !== origin || confirm.pathname !== '/agent/confirm'
    || !nonempty(expiresAt) || !Number.isFinite(Date.parse(expiresAt))) fail('protocol');
  return { joinId, pollSecret, confirmUrl, expiresAt, origin, ...(body['autoConfirmed'] === true ? { autoConfirmed: true as const } : {}),
    ...(typeof body['rejoinSecret'] === 'string' ? { rejoinSecret: body['rejoinSecret'] } : {}),
    ...(homeserver ? { homeserver: homeserver.origin } : {}) };
}

/** Throws `homeserver_unreachable` when this machine cannot reach it, so nobody is asked to approve an agent that can't join. */
export async function checkHomeserver(homeserver: string, deps: FetchDeps & Pick<PollOptions, 'sleep'> = {}): Promise<void> {
  for (let retried = false; ; retried = true) {
    let failure: unknown;
    try {
      const response = await (deps.fetch ?? fetch)(new URL('/_matrix/client/versions', homeserver).href, { signal: AbortSignal.timeout(10_000) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch (error) { failure = error; }
    if (retried) throw homeserverUnreachable(homeserver, failure);
    await (deps.sleep ?? sleep)(1000);
  }
}

function endpoint(input: JoinSession, path: string): URL {
  try {
    const url = new URL(path, input.origin);
    url.searchParams.set('joinId', input.joinId);
    return url;
  } catch { return fail('protocol'); }
}
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(); return; }
    const abort = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
function credentials(value: unknown): AgentCredentials {
  const { homeserver, userId, accessToken, deviceId, roomId, transport } = record(value);
  if (!nonempty(homeserver) || !parseUrl(homeserver) || !nonempty(userId)
    || !nonempty(accessToken) || !nonempty(deviceId) || !nonempty(roomId)) fail('protocol');
  return { homeserver, userId, accessToken, deviceId, roomId, ...(transport === 'local' ? { transport: 'local' as const } : {}) };
}

export async function pollJoin(input: JoinSession, options: PollOptions = {}): Promise<AgentCredentials> {
  const { timeoutMs = 600_000, intervalMs = 2000, signal } = options;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0 || !Number.isFinite(timeoutMs) || timeoutMs < 0) fail('protocol');
  if (signal?.aborted) fail('network');
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    const stop = (error: KhalaClientError): void => {
      // Settle the safe error before aborting any in-flight fetch/body read.
      reject(error);
      controller.abort();
    };
    timer = setTimeout(() => stop(new KhalaClientError('join_expired', 'timeout')), timeoutMs);
    abort = () => stop(new KhalaClientError('internal_error', 'network'));
    signal?.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([pollUntilDeadline(input, { ...options, signal: controller.signal }), stopped]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

async function pollUntilDeadline(input: JoinSession, options: PollOptions): Promise<AgentCredentials> {
  const { intervalMs = 2000, timeoutMs = 600_000, signal, now = Date.now } = options;
  const deadline = now() + timeoutMs;
  const url = endpoint(input, '/api/agent/join/poll');
  for (;;) {
    if (signal?.aborted) fail('network');
    if (now() > deadline) expired('timeout');
    let response: Response | undefined;
    try {
      response = await (options.fetch ?? fetch)(url.href, {
        method: 'GET', headers: { authorization: `Bearer ${input.pollSecret}` }, ...(signal ? { signal } : {}),
      });
    } catch { /* Transient network failures are pending until the deadline. */ }
    if (signal?.aborted) fail('network');
    if (now() > deadline) expired('timeout');
    if (response) {
      if (response.status !== 200) {
        try { await response.body?.cancel(); } catch { /* Cleanup must not change retry behavior. */ }
      }
      if (response.status === 404) expired('not_found');
      if (response.status === 200) {
        const body = await json(response);
        if (signal?.aborted) fail('network');
        if (now() > deadline) expired('timeout');
        if (body['state'] === 'confirmed') return credentials(body['credentials']);
        if (body['state'] === 'claimed' || body['state'] === 'expired') expired(body['state']);
        if (body['state'] !== 'pending') fail('protocol');
      } else if (response.status !== 429 && !(response.status >= 500 && response.status <= 599)) fail('protocol');
    }
    if (now() + intervalMs > deadline) expired('timeout');
    try { await (options.sleep ?? sleep)(intervalMs, signal); } catch { fail('network'); }
  }
}

/** A failed server-side invite (503 unavailable) or a rate limit (429) leaves the join claimed, so ready
 * is retried with backoff until the invite window ends. */
export async function reportReady(input: JoinSession, deps: FetchDeps & Pick<PollOptions, 'sleep' | 'now' | 'signal' | 'timeoutMs'> = {}): Promise<void> {
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.timeoutMs ?? 120_000);
  for (let delay = 1000; ; delay = Math.min(delay * 2, 15_000)) {
    const response = await post(endpoint(input, '/api/agent/join/ready'), input.origin, {}, deps, input.pollSecret);
    if (response.status === 204) return;
    const code = serverCode(await json(response));
    if ((response.status === 429 || response.status === 503 && code === 'unavailable') && now() + delay <= deadline) {
      try { await (deps.sleep ?? sleep)(delay, deps.signal); } catch { fail('network'); }
      continue;
    }
    readyError(response.status, code);
  }
}
/** Lets the approval page stop waiting. Best effort: older servers have no such route, and the agent's own error stands either way. */
export async function reportFailed(input: JoinSession, reason: AgentJoinFailure, deps: FetchDeps = {}): Promise<void> {
  const timed: typeof fetch = (url, init) => (deps.fetch ?? fetch)(url, { ...init, signal: AbortSignal.timeout(5000) });
  try { await (await post(endpoint(input, '/api/agent/join/failed'), input.origin, { reason }, { ...deps, fetch: timed }, input.pollSecret)).body?.cancel(); }
  catch { /* The page falls back to its own deadline. */ }
}
function readyError(status: number, code: unknown): never {
  if (status === 404) fail('ready_not_found');
  if (status === 409) fail('not_confirmed');
  gatewayError(status, code);
  fail('protocol');
}
