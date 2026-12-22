import { type Decoded, type DecodeError, decodeWith, fail, identifier, label, literal, object, utcTimestamp, utf8Length } from '../messaging/decode';
import { validateAgentName } from '../messaging/agent-names';

import { isHarnessId, type HarnessId } from './harness';

export type Harness = HarnessId;

// POST /api/agent/join            (no auth; rate-limited per IP)
export type AgentJoinRequest = { link: string; harness: Harness; label: string; sessionId?: string; rejoinSecret?: string };   // label 1..40 chars, validateAgentName rules
export type AgentRejoinRequest = { roomId: string; harness: Harness; sessionId: string; rejoinSecret: string; label: string };
// POST /api/agent/rejoin rotates the rejoin secret only when the request carries this header set to '1';
// the 201 then returns the next secret in `rejoinSecret`. Clients released before rotation never save a
// rotated secret, so without the header the secret stays as it is. A header, not a body field: control
// planes released before rotation reject unknown body fields but ignore unknown headers.
export const AGENT_REJOIN_ROTATION_HEADER = 'x-khala-rejoin-rotation';
/** `homeserver`: where the agent will connect once approved, so it can check that before it asks anyone. Hosted channels only. */
export type AgentJoinCreated = { joinId: string; pollSecret: string; confirmUrl: string; expiresAt: string; autoConfirmed?: true; rejoinSecret?: string; homeserver?: string }; // 201
// errors: 400 invalid_link | invalid_label | invalid_harness ; 404 link_unavailable ; 429 rate_limited

// GET /api/agent/join/poll?joinId=<joinId>      header: Authorization: Bearer <pollSecret>
export type AgentJoinPoll =
  | { state: 'pending' }
  | { state: 'confirmed'; credentials: AgentCredentials }   // returned exactly once
  | { state: 'claimed' }                                     // credentials already taken
  | { state: 'expired' };
// errors: 404 not_found (also for a wrong pollSecret; never 403)

export type AgentCredentials = {
  homeserver: string;      // e.g. "https://127.0.0.1:8443" locally
  userId: string;          // "@agent-1a2b3c4d-x9y8z7:khala.local"
  accessToken: string;
  deviceId: string;        // "KH_AGENT_<uuid8>"
  roomId: string;          // the channel's Matrix room id
  transport?: 'matrix' | 'local'; // absent means matrix
};

// POST /api/agent/join/ready?joinId=<joinId>   header: Authorization: Bearer <pollSecret>
// body: {}  → 204 ; 404 not_found ; 409 not_confirmed

// POST /api/agent/join/failed?joinId=<joinId>  header: Authorization: Bearer <pollSecret>
// The approved agent took its credentials but could not join, so the approval page can stop waiting.
// body: { reason: AgentJoinFailure } → 204 (also once ready, which stays) ; 400 invalid_reason ; 404 not_found ; 409 not_confirmed
/** A fixed set, because the page shows its own words for each and never text from the agent. */
export const AGENT_JOIN_FAILURES = ['homeserver_unreachable', 'other'] as const;
export type AgentJoinFailure = typeof AGENT_JOIN_FAILURES[number];
export const isAgentJoinFailure = (value: unknown): value is AgentJoinFailure => (AGENT_JOIN_FAILURES as readonly unknown[]).includes(value);

// GET  /api/human/agent-join?joinId=<joinId>          (human session cookie)
export type AgentJoinView = { joinId: string; label: string; harness: Harness; channelName: string; roomId: string;
  state: 'pending' | 'confirmed' | 'claimed' | 'ready' | 'expired'; agentUserId?: string;
  /** With `claimed` only: the agent gave up, and why. */
  failure?: AgentJoinFailure;
  /**
   * `join`: the viewer is not in the channel, but the invite the agent used admits them; confirming adds both.
   * `auto`: Approve joins is off and the viewer is a member who issued the link the agent used; the page confirms without a click.
   */
  access?: 'join' | 'auto' };
// errors: 401 signed_out ; 403 not_member | wrong_account ; 404 not_found ; 410 invite_unavailable

// POST /api/human/agent-join/confirm?joinId=<joinId>  (human session cookie + CSRF header as other human POSTs)
// body: {} → 200 AgentJoinView (state 'confirmed', agentUserId set; 'expired' once the request expired). Idempotent for the same owner; 409 already_confirmed_by_other.

// GET  /api/human/agent-join/status?joinId=<joinId>   → 200 AgentJoinView   (browser polls every 1s until state === 'ready'; 'claimed': the agent took its credentials; 'ready': the server invited it)

/**
 * - **Exact paths only.** The control gateway matches exact paths (`apps/control/src/runtime/handler.ts:9-14`), so `joinId` always travels as a query parameter, never as a path segment.
 * - **Origin header.** Every agent-client POST sends `Origin: <app origin>`, the origin of the channel link. The gateway rejects a POST whose Origin is foreign (`apps/control/src/auth/csrf.ts:14-20`).
 * - **Confirm URL.** The `confirmUrl` is `<app origin>/agent/confirm?joinId=<joinId>`.
 */
export const AGENT_LABEL_MAX_CHARS = 40;
export const M1_LABEL_MAX_BYTES = 512;
export const CHANNEL_LINK_MAX_BYTES = 2048;
const ERROR_CODES = ['invalid_link', 'invalid_label', 'invalid_harness', 'invalid_reason', 'link_unavailable', 'rejoin_unavailable', 'route_not_found', 'rate_limited', 'not_found', 'not_confirmed', 'signed_out', 'not_member', 'already_confirmed_by_other', 'wrong_account', 'invite_unavailable'] as const;
export type AgentJoinErrorCode = typeof ERROR_CODES[number];
export type AgentJoinError = { error: AgentJoinErrorCode };
export const AGENT_JOIN_PATH = '/api/agent/join';
export const AGENT_REJOIN_PATH = '/api/agent/rejoin';
export function decodeAgentRejoinRequest(input: unknown): Decoded<AgentRejoinRequest> {
  return decodeWith(() => {
    const r = object(input, '', ['roomId', 'harness', 'sessionId', 'rejoinSecret', 'label']);
    if (!validAgentSessionId(r.field('sessionId'))) fail(r.at('sessionId'), 'invalid_value');
    if (!validAgentRejoinSecret(r.field('rejoinSecret'))) fail(r.at('rejoinSecret'), 'invalid_value');
    return { roomId: readRoomId(r.field('roomId'), r.at('roomId')), harness: readHarness(r.field('harness'), r.at('harness')),
      sessionId: r.field('sessionId') as string, rejoinSecret: r.field('rejoinSecret') as string, label: readAgentLabel(r.field('label'), r.at('label')) };
  });
}
export const agentJoinPollPath = (id: string): string => `/api/agent/join/poll?joinId=${encodeURIComponent(id)}`;
export const agentJoinReadyPath = (id: string): string => `/api/agent/join/ready?joinId=${encodeURIComponent(id)}`;
export const agentJoinFailedPath = (id: string): string => `/api/agent/join/failed?joinId=${encodeURIComponent(id)}`;
export const humanAgentJoinPath = (id: string): string => `/api/human/agent-join?joinId=${encodeURIComponent(id)}`;
export const humanAgentJoinConfirmPath = (id: string): string => `/api/human/agent-join/confirm?joinId=${encodeURIComponent(id)}`;
export const humanAgentJoinStatusPath = (id: string): string => `/api/human/agent-join/status?joinId=${encodeURIComponent(id)}`;
export const agentConfirmPagePath = (id: string): string => `/agent/confirm?joinId=${encodeURIComponent(id)}`;

export function readHarness(input: unknown, path: string): Harness {
  if (typeof input !== 'string') fail(path, 'wrong_type');
  if (!isHarnessId(input)) fail(path, 'invalid_value');
  return input;
}

export function readAgentLabel(input: unknown, path: string): string {
  if (typeof input !== 'string') fail(path, 'wrong_type');
  const checked = validateAgentName(input);
  if (!checked.ok || checked.name !== input || [...input].length > AGENT_LABEL_MAX_CHARS) fail(path, 'invalid_value');
  return input;
}

export function readHttpUrl(input: unknown, path: string): string {
  if (typeof input !== 'string') fail(path, 'wrong_type');
  let url: URL;
  try { url = new URL(input); } catch { fail(path, 'invalid_value'); }
  if (url.username || url.password || url.hash
    || !(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) fail(path, 'invalid_value');
  return input;
}

export function readChannelLink(input: unknown, path: string): string {
  const value = readHttpUrl(input, path);
  const url = new URL(value);
  if (url.href !== value || utf8Length(value) > CHANNEL_LINK_MAX_BYTES || url.search || !/^\/join\/[A-Za-z0-9_-]{8,256}$/u.test(url.pathname)) fail(path, 'invalid_value');
  return value;
}

export function readMatrixUserId(input: unknown, path: string): string {
  const value = identifier(input, path);
  if (!/^@[^\s:]+:\S+$/u.test(value)) fail(path, 'invalid_value');
  return value;
}

export function readRoomId(input: unknown, path: string): string {
  const value = identifier(input, path);
  if (!/^!\S+$/u.test(value)) fail(path, 'invalid_value');
  return value;
}

export const validAgentSessionId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(value);

export const validAgentRejoinSecret = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value);

export function decodeAgentJoinRequest(input: unknown): Decoded<AgentJoinRequest> {
  return decodeWith(() => {
    const hasSession = typeof input === 'object' && input !== null && Object.hasOwn(input, 'sessionId');
    const hasSecret = typeof input === 'object' && input !== null && Object.hasOwn(input, 'rejoinSecret');
    const r = object(input, '', ['link', 'harness', 'label', ...(hasSession ? ['sessionId'] : []), ...(hasSecret ? ['rejoinSecret'] : [])]);
    if (hasSecret && !validAgentRejoinSecret(r.field('rejoinSecret'))) fail(r.at('rejoinSecret'), 'invalid_value');
    if (hasSession && !validAgentSessionId(r.field('sessionId'))) fail(r.at('sessionId'), 'invalid_value');
    return { ...(hasSecret ? { rejoinSecret: r.field('rejoinSecret') as string } : {}), ...(hasSession ? { sessionId: r.field('sessionId') as string } : {}), link: readChannelLink(r.field('link'), r.at('link')), harness: readHarness(r.field('harness'), r.at('harness')), label: readAgentLabel(r.field('label'), r.at('label')) };
  });
}

export function decodeAgentJoinCreated(input: unknown): Decoded<AgentJoinCreated> {
  return decodeWith(() => {
    const auto = typeof input === 'object' && input !== null && Object.hasOwn(input, 'autoConfirmed');
    const hasRejoinSecret = typeof input === 'object' && input !== null && Object.hasOwn(input, 'rejoinSecret');
    const hasHomeserver = typeof input === 'object' && input !== null && Object.hasOwn(input, 'homeserver');
    const r = object(input, '', ['joinId', 'pollSecret', 'confirmUrl', 'expiresAt', ...(auto ? ['autoConfirmed'] : []), ...(hasRejoinSecret ? ['rejoinSecret'] : []), ...(hasHomeserver ? ['homeserver'] : [])]);
    if (auto && r.field('autoConfirmed') !== true) fail(r.at('autoConfirmed'), 'invalid_value');
    if (hasRejoinSecret && !validAgentRejoinSecret(r.field('rejoinSecret'))) fail(r.at('rejoinSecret'), 'invalid_value');
    const joinId = identifier(r.field('joinId'), r.at('joinId'));
    const confirmUrl = readHttpUrl(r.field('confirmUrl'), r.at('confirmUrl'));
    const url = new URL(confirmUrl);
    const keys = [...url.searchParams.keys()];
    if (url.pathname !== '/agent/confirm' || keys.length !== 1 || keys[0] !== 'joinId' || url.searchParams.get('joinId') !== joinId) fail(r.at('confirmUrl'), 'invalid_value');
    return { joinId, pollSecret: identifier(r.field('pollSecret'), r.at('pollSecret')), confirmUrl, expiresAt: utcTimestamp(r.field('expiresAt'), r.at('expiresAt')), ...(auto ? { autoConfirmed: true as const } : {}), ...(hasRejoinSecret ? { rejoinSecret: r.field('rejoinSecret') as string } : {}), ...(hasHomeserver ? { homeserver: readOrigin(r.field('homeserver'), r.at('homeserver')) } : {}) };
  });
}

function readOrigin(input: unknown, path: string): string {
  const value = readHttpUrl(input, path);
  if (new URL(value).origin !== value) fail(path, 'invalid_value');
  return value;
}

function readCredentials(input: unknown, path: string): AgentCredentials {
  const transport = typeof input === 'object' && input !== null && Object.hasOwn(input, 'transport');
  const r = object(input, path, ['homeserver', 'userId', 'accessToken', 'deviceId', 'roomId', ...(transport ? ['transport'] : [])]);
  return {
    homeserver: readOrigin(r.field('homeserver'), r.at('homeserver')),
    userId: readMatrixUserId(r.field('userId'), r.at('userId')),
    accessToken: identifier(r.field('accessToken'), r.at('accessToken')),
    deviceId: identifier(r.field('deviceId'), r.at('deviceId')),
    roomId: readRoomId(r.field('roomId'), r.at('roomId')),
    ...(transport ? { transport: literal(r.field('transport'), r.at('transport'), ['matrix', 'local']) } : {}),
  };
}

export function decodeAgentCredentials(input: unknown): Decoded<AgentCredentials> {
  return decodeWith(() => readCredentials(input, ''));
}

export function decodeAgentJoinPoll(input: unknown): Decoded<AgentJoinPoll> {
  return decodeWith(() => {
    const state = literal((input as Record<string, unknown> | null)?.['state'], 'state', ['pending', 'confirmed', 'claimed', 'expired']);
    const r = object(input, '', state === 'confirmed' ? ['state', 'credentials'] : ['state']);
    return state === 'confirmed' ? { state, credentials: readCredentials(r.field('credentials'), r.at('credentials')) } : { state };
  });
}

export function decodeAgentJoinView(input: unknown): Decoded<AgentJoinView> {
  return decodeWith(() => {
    const hasAgent = typeof input === 'object' && input !== null && Object.hasOwn(input, 'agentUserId');
    const hasAccess = typeof input === 'object' && input !== null && Object.hasOwn(input, 'access');
    const hasFailure = typeof input === 'object' && input !== null && Object.hasOwn(input, 'failure');
    const r = object(input, '', ['joinId', 'label', 'harness', 'channelName', 'roomId', 'state', ...(hasAgent ? ['agentUserId'] : []), ...(hasAccess ? ['access'] : []), ...(hasFailure ? ['failure'] : [])]);
    return {
      joinId: identifier(r.field('joinId'), r.at('joinId')),
      label: readAgentLabel(r.field('label'), r.at('label')),
      harness: readHarness(r.field('harness'), r.at('harness')),
      channelName: label(r.field('channelName'), r.at('channelName'), M1_LABEL_MAX_BYTES),
      roomId: readRoomId(r.field('roomId'), r.at('roomId')),
      state: literal(r.field('state'), r.at('state'), ['pending', 'confirmed', 'claimed', 'ready', 'expired']),
      ...(hasAgent ? { agentUserId: readMatrixUserId(r.field('agentUserId'), r.at('agentUserId')) } : {}),
      ...(hasAccess ? { access: literal(r.field('access'), r.at('access'), ['join', 'auto']) } : {}),
      ...(hasFailure ? { failure: literal(r.field('failure'), r.at('failure'), AGENT_JOIN_FAILURES) } : {}),
    };
  });
}

export function decodeAgentJoinError(input: unknown): Decoded<AgentJoinError> {
  return decodeWith(() => {
    const r = object(input, '', ['error']);
    return { error: literal(r.field('error'), r.at('error'), ERROR_CODES) };
  });
}

export function agentJoinRequestErrorCode(error: DecodeError): 'invalid_label' | 'invalid_harness' | 'invalid_link' {
  return error.path.startsWith('label') ? 'invalid_label' : error.path.startsWith('harness') ? 'invalid_harness' : 'invalid_link';
}
