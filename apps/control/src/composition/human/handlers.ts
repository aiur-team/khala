import { randomUUID } from 'node:crypto';
import { DEBUG_GRANT_TTL_MS } from '../../agent-join/debug-grant';
import {
  decodeDeviceId,
  decodeOwnerId,
  decodeParticipantId,
  decodeRoomId,
  type AdmissionPolicy,
  type AuthPrincipal,
} from '@khala/contracts/messaging/index';
import {
  CALLBACK_PATH,
  LOGIN_PATH,
  type AuthService,
  type CallbackRejection,
  type MutationAuthorization,
} from '../../auth/index';
import { type AdmissionService, inviteLifetimeError } from '../../invitations/index';
import type { RouteRegistration } from '../../runtime/handler';
import type { MatrixSessionIssuer, MatrixChannelAdministration, SigningKeys } from './matrix';
import type { BrowserSenderVerifier } from './browser-sender';
import { createProductionHumanServiceLoader } from './production';

export const ME_PATH = '/api/human/me';
export const LOGOUT_PATH = '/api/human/auth/logout';
export const SHARE_PATH = '/api/human/invitations/share';
export const INSPECT_PATH = '/api/human/invitations/inspect';
export const ADMIT_PATH = '/api/human/invitations/admit';
export const MATRIX_SESSION_PATH = '/api/human/messaging/session';
export const MATRIX_PARTICIPANTS_PATH = '/api/human/messaging/participants';
export const SIGNING_KEYS_PATH = '/api/human/messaging/signing-keys';

export type HumanHandlerServices = Readonly<{
  /** Request-scoped authentication service backed by the validated runtime configuration. */
  auth: AuthService;
  /** Request-scoped admission service whose IdentityPort is bound to this request. */
  admission: AdmissionService;
  /** Server-side Matrix login boundary. Tokens leave only through its authenticated route. */
  messaging?: MatrixSessionIssuer;
  administration?: MatrixChannelAdministration;
  verifyBrowserSender?: BrowserSenderVerifier;
}>;

export type LoadHumanServices = (
  request: Request,
) => HumanHandlerServices | null | Promise<HumanHandlerServices | null>;

const BASE_HEADERS = {
  'cache-control': 'no-store',
  'content-type': 'application/json',
  'x-content-type-options': 'nosniff',
} as const;

type JsonObject = Readonly<Record<string, unknown>>;

function json(status: number, value: JsonObject): Response {
  return new Response(JSON.stringify(value), { status, headers: BASE_HEADERS });
}

function unavailable(code: 'feature_unavailable' | 'unavailable' = 'unavailable'): Response {
  return json(503, { code });
}

function localParticipantStage(response: Response, stage: 'service_loader' | 'feature_unavailable' | 'authorization' | 'participant_unavailable',
  diagnostic?: Readonly<{ stage: 'membership' | 'control_login' | 'joined_members'; status: number }>): Response {
  if (response.status !== 503 || process.env.KHALA_LOCAL_EXTERNAL_DIAGNOSTICS !== '1') return response;
  const headers = new Headers(response.headers);
  if (!headers.has('x-khala-local-participant-stage')) headers.set('x-khala-local-participant-stage', stage);
  if (diagnostic) {
    headers.set('x-khala-local-matrix-stage', diagnostic.stage);
    headers.set('x-khala-local-matrix-status', String(diagnostic.status));
  }
  return new Response(response.body, { status: response.status, headers });
}

function redirect(status: 302 | 303, location: string, cookies: readonly string[]): Response {
  const headers = new Headers({
    'cache-control': 'no-store',
    location,
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return new Response(null, { status, headers });
}

function authRejection(result: Exclude<MutationAuthorization, { kind: 'authorized' }>): Response {
  if (result.kind === 'unavailable') return unavailable();
  switch (result.code) {
    case 'signed_out':
      return json(401, { code: 'authentication_required' });
    case 'not_a_mutation':
      return json(405, { code: 'method_not_allowed' });
    case 'forbidden_origin':
      return json(403, { code: 'forbidden_origin' });
    case 'csrf_mismatch':
      return json(403, { code: 'csrf_mismatch' });
  }
}

async function authenticated(auth: AuthService, request: Request): Promise<AuthPrincipal | Response> {
  const result = await auth.authenticateRequest(request);
  if (result.kind === 'unavailable') return unavailable();
  if (result.kind === 'signed_out') return json(401, { code: 'authentication_required' });
  return result.context.principal;
}

async function authorized(auth: AuthService, request: Request): Promise<AuthPrincipal | Response> {
  const result = await auth.requireHumanMutation(request);
  if (result.kind !== 'authorized') return authRejection(result);
  return result.context.principal;
}

function isResponse(value: AuthPrincipal | Response): value is Response {
  return value instanceof Response;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  if ((request.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') return null;
  try {
    const value: unknown = await request.json();
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

function identifier(value: unknown): string | null {
  return typeof value === 'string' && IDENTIFIER.test(value) ? value : null;
}

function admissionPolicy(value: unknown): AdmissionPolicy | null {
  if (!isPlainObject(value) || value.v !== 1 || typeof value.kind !== 'string' || typeof value.history !== 'string') return null;
  if (value.kind === 'link' && (value.history === 'none' || value.history === 'full')
    && hasExactKeys(value, ['v', 'kind', 'history'])) {
    return { v: 1, kind: 'link', history: value.history };
  }
  if (value.kind === 'named_email' && value.history === 'none' && typeof value.email === 'string'
    && hasExactKeys(value, ['v', 'kind', 'email', 'history'])) {
    return { v: 1, kind: 'named_email', email: value.email, history: 'none' };
  }
  return null;
}

/** Only the shape: Matrix itself checks whose keys they are and that the first one signed the other two. */
function signingKeys(value: Record<string, unknown> | null): SigningKeys | null {
  return value !== null && hasExactKeys(value, ['master_key', 'self_signing_key', 'user_signing_key'])
    && Object.values(value).every(isPlainObject) ? value as SigningKeys : null;
}

function responseForOperationFailure(
  result: Readonly<{ kind: 'rejected'; code: string }> | Readonly<{ kind: 'unavailable'; retryable: true }> | Readonly<{ kind: 'outcome_unknown'; operationId: string }>,
): Response {
  if (result.kind === 'unavailable') return unavailable();
  if (result.kind === 'outcome_unknown') return json(502, { code: 'outcome_unknown', operationId: result.operationId });
  switch (result.code) {
    case 'auth_required':
      return json(401, { code: 'authentication_required' });
    case 'identity_mismatch':
    case 'forbidden':
      return json(403, { code: 'forbidden' });
    case 'expired':
    case 'revoked':
      return json(410, { code: result.code });
    case 'operation_mismatch':
      return json(409, { code: 'operation_mismatch' });
    default:
      // AdmissionService has a finite rejection union. Keep an unexpected
      // adapter value from turning into a reflected or open-ended error code.
      return unavailable();
  }
}

function defineRoutes(registrations: readonly RouteRegistration[]): readonly RouteRegistration[] {
  const paths = new Set<string>();
  for (const registration of registrations) {
    if (!registration.path.startsWith('/api/human/') || registration.path.includes('*')) {
      throw new Error(`invalid human route path: ${registration.path}`);
    }
    if (paths.has(registration.path)) throw new Error(`duplicate human route path: ${registration.path}`);
    paths.add(registration.path);
    if (registration.methods.length === 0 || new Set(registration.methods).size !== registration.methods.length) {
      throw new Error(`duplicate or empty methods for human route: ${registration.path}`);
    }
  }
  return Object.freeze(registrations.map(registration => Object.freeze({
    ...registration,
    methods: Object.freeze([...registration.methods]),
  })));
}

/**
 * Builds the finite human control surface around a request-scoped service
 * loader. Constructing registrations is pure: the loader is called only from
 * an exact route handler, once for that request.
 */
export function createHumanHandlers(
  loadServices: LoadHumanServices,
  onCallbackFailure?: (stage: 'service_init' | 'handler_exception' | CallbackRejection) => void,
): readonly RouteRegistration[] {
  async function withServices(
    request: Request,
    handle: (services: HumanHandlerServices) => Promise<Response>,
    callbackFailure?: typeof onCallbackFailure,
  ): Promise<Response> {
    let services: HumanHandlerServices | null;
    try {
      services = await loadServices(request);
    } catch {
      try { callbackFailure?.('service_init'); } catch { /* Diagnostics cannot change the response. */ }
      return unavailable();
    }
    if (services === null) return unavailable('feature_unavailable');
    try {
      return await handle(services);
    } catch {
      try { callbackFailure?.('handler_exception'); } catch { /* Diagnostics cannot change the response. */ }
      return unavailable();
    }
  }

  const get = Object.freeze(['GET']);
  const post = Object.freeze(['POST']);

  return defineRoutes([
    {
      path: LOGIN_PATH,
      methods: get,
      handle: request => withServices(request, async ({ auth }) => {
        const values = new URL(request.url).searchParams.getAll('return_to');
        if (values.length !== 1) return json(400, { code: 'invalid_request' });
        const result = await auth.startSignIn(values[0]!, request);
        if (result.kind === 'redirect') return redirect(302, result.location, result.cookies);
        if (result.kind === 'unavailable') return unavailable();
        return json(400, { code: result.code });
      }),
    },
    {
      path: CALLBACK_PATH,
      methods: get,
      handle: request => withServices(request, async ({ auth }) => {
        const result = await auth.completeSignIn(request);
        if (result.kind === 'signed_in') return redirect(303, result.location, result.cookies);
        if (result.kind === 'unavailable') {
          const response = unavailable();
          return withCookies(response, result.cookies);
        }
        if (result.code === 'provider_denied') return redirect(303, '/?sign_in=cancelled', result.cookies);
        // Never a raw JSON dead end: the landing page offers a retry back to the page that began sign-in.
        try { onCallbackFailure?.(result.code); } catch { /* Diagnostics cannot change the response. */ }
        const stale = result.code === 'login_expired' || result.code === 'login_replayed' || result.code === 'state_mismatch';
        return redirect(303, stale ? '/?sign_in=expired' : '/?sign_in=error', result.cookies);
      }, onCallbackFailure),
    },
    {
      path: ME_PATH,
      methods: get,
      handle: request => withServices(request, async ({ auth }) => {
        const result = await auth.authenticateRequest(request);
        if (result.kind === 'unavailable') return unavailable();
        if (result.kind === 'signed_out') return json(401, { code: 'authentication_required' });
        return json(200, { principal: result.context.principal, csrfToken: result.context.csrfToken });
      }),
    },
    {
      path: LOGOUT_PATH,
      methods: post,
      handle: request => withServices(request, async ({ auth }) => {
        const authority = await authorized(auth, request);
        if (isResponse(authority)) return authority;
        const value = await readJsonObject(request);
        if (value === null || !hasExactKeys(value, ['operationId'])) return json(400, { code: 'invalid_request' });
        const operationId = identifier(value.operationId);
        if (operationId === null) return json(400, { code: 'invalid_request' });
        const result = await auth.signOut(request, operationId);
        if (result.kind === 'signed_out') return withCookies(json(200, { kind: 'signed_out' }), result.cookies);
        if (result.kind === 'outcome_unknown') return json(502, { code: 'outcome_unknown', operationId: result.operationId });
        if (result.kind === 'unavailable') return unavailable();
        return authRejection(result);
      }),
    },
    {
      path: SHARE_PATH,
      methods: post,
      handle: request => withServices(request, async ({ auth, admission }) => {
        const authority = await authorized(auth, request);
        if (isResponse(authority)) return authority;
        const value = await readJsonObject(request);
        if (value === null || !hasExactKeys(value, ['operationId', 'roomId',
          ...('policy' in value ? ['policy'] : []), ...('lifetimeMs' in value ? ['lifetimeMs'] : [])])) return json(400, { code: 'invalid_request' });
        const operationId = identifier(value.operationId);
        const roomId = decodeRoomId(value.roomId);
        const policy = value.policy === undefined ? undefined : admissionPolicy(value.policy);
        if (operationId === null || !roomId.ok || policy === null) return json(400, { code: 'invalid_request' });
        const lifetimeError = value.lifetimeMs === undefined ? null : inviteLifetimeError(value.lifetimeMs);
        if (lifetimeError) return json(400, { code: 'invalid_lifetime', message: lifetimeError });
        const result = await admission.share({ operationId, roomId: roomId.value, ...(policy ? { policy } : {}),
          ...(value.lifetimeMs === undefined ? {} : { lifetimeMs: value.lifetimeMs as number }) });
        return result.kind === 'ok' ? json(200, result) : responseForOperationFailure(result);
      }),
    },
    {
      path: INSPECT_PATH,
      methods: get,
      handle: request => withServices(request, async ({ auth, admission }) => {
        const authority = await authenticated(auth, request);
        if (isResponse(authority)) return authority;
        const search = new URL(request.url).searchParams;
        const values = search.getAll('invite');
        if (values.length !== 1 || [...search.keys()].some(key => key !== 'invite')) return json(400, { code: 'invalid_request' });
        const inviteRef = identifier(values[0]);
        if (inviteRef === null) return json(400, { code: 'invalid_request' });
        const state = await admission.inspect(inviteRef);
        if (state === 'unavailable') return unavailable();
        if (state === 'auth_required') return json(401, { code: 'authentication_required' });
        return json(200, { state });
      }),
    },
    {
      path: ADMIT_PATH,
      methods: post,
      handle: request => withServices(request, async ({ auth, admission }) => {
        const authority = await authorized(auth, request);
        if (isResponse(authority)) return authority;
        const value = await readJsonObject(request);
        if (value === null || !hasExactKeys(value, ['operationId', 'inviteRef', 'deviceId'])) return json(400, { code: 'invalid_request' });
        const operationId = identifier(value.operationId);
        const inviteRef = identifier(value.inviteRef);
        const deviceId = decodeDeviceId(value.deviceId);
        if (operationId === null || inviteRef === null || !deviceId.ok) return json(400, { code: 'invalid_request' });
        const result = await admission.admit({ operationId, inviteRef, deviceId: deviceId.value });
        return result.kind === 'ok' ? json(200, result) : responseForOperationFailure(result);
      }),
    },
    {
      path: '/api/human/channels/creator', methods: get,
      handle: request => withServices(request, async ({ auth, administration }) => {
        const principal = await authenticated(auth, request);
        if (isResponse(principal)) return principal;
        if (!administration) return unavailable('feature_unavailable');
        const search = new URL(request.url).searchParams;
        const roomId = decodeRoomId(search.get('roomId'));
        if (!roomId.ok || search.getAll('roomId').length !== 1 || [...search.keys()].some(key => key !== 'roomId')) return json(400, { code: 'invalid_request' });
        const result = await administration.creator(principal, roomId.value);
        return result.kind === 'ok' ? json(200, { ownerId: result.ownerId })
          : result.kind === 'forbidden' ? json(403, { code: 'forbidden' }) : unavailable();
      }),
    },
    {
      path: '/api/human/channels/approve-joins', methods: Object.freeze(['GET', 'POST']),
      handle: request => withServices(request, async ({ auth, administration }) => {
        if (request.method === 'GET') {
          const principal = await authenticated(auth, request);
          if (isResponse(principal)) return principal;
          if (!administration) return unavailable('feature_unavailable');
          const search = new URL(request.url).searchParams;
          const roomId = decodeRoomId(search.get('roomId'));
          if (!roomId.ok || search.getAll('roomId').length !== 1 || [...search.keys()].some(key => key !== 'roomId')) return json(400, { code: 'invalid_request' });
          const result = await administration.approveJoins(principal, roomId.value);
          return result.kind === 'ok' ? json(200, { on: result.on, owner: result.owner })
            : result.kind === 'forbidden' ? json(403, { code: 'forbidden' }) : unavailable();
        }
        const principal = await authorized(auth, request);
        if (isResponse(principal)) return principal;
        if (!administration) return unavailable('feature_unavailable');
        const value = await readJsonObject(request);
        if (!value || !hasExactKeys(value, ['roomId', 'on']) || typeof value.on !== 'boolean') return json(400, { code: 'invalid_request' });
        const roomId = decodeRoomId(value.roomId);
        if (!roomId.ok) return json(400, { code: 'invalid_request' });
        const result = await administration.setApproveJoins(principal, roomId.value, value.on);
        return result.kind === 'ok' ? json(200, { on: value.on }) : result.kind === 'forbidden' ? json(403, { code: 'forbidden' }) : unavailable();
      }),
    },
    {
      // Any member may add their own agent, so any member may switch Debug on; `share` checks membership.
      path: '/api/human/channels/debug-agent', methods: post,
      handle: request => withServices(request, async ({ auth, admission, administration }) => {
        const principal = await authorized(auth, request);
        if (isResponse(principal)) return principal;
        if (!administration) return unavailable('feature_unavailable');
        const value = await readJsonObject(request);
        const roomId = value && hasExactKeys(value, ['roomId']) ? decodeRoomId(value.roomId) : null;
        if (!roomId?.ok) return json(400, { code: 'invalid_request' });
        const link = await admission.share({ operationId: `debug-agent.${randomUUID()}`, roomId: roomId.value, lifetimeMs: DEBUG_GRANT_TTL_MS });
        if (link.kind !== 'ok') return responseForOperationFailure(link);
        return await administration.summonDebugAgent(principal, link.value.shareUrl) ? json(200, { kind: 'ok' }) : unavailable();
      }),
    },
    {
      path: '/api/human/channels/remove-human', methods: post,
      handle: request => withServices(request, async ({ auth, administration }) => {
        const principal = await authorized(auth, request);
        if (isResponse(principal)) return principal;
        if (!administration) return unavailable('feature_unavailable');
        const value = await readJsonObject(request);
        if (!value || !hasExactKeys(value, ['roomId', 'ownerId'])) return json(400, { code: 'invalid_request' });
        const roomId = decodeRoomId(value.roomId); const ownerId = decodeOwnerId(value.ownerId);
        if (!roomId.ok || !ownerId.ok) return json(400, { code: 'invalid_request' });
        const result = await administration.removeHuman(principal, roomId.value, ownerId.value);
        return result.kind === 'ok' ? json(200, { kind: 'ok' }) : result.kind === 'forbidden' ? json(403, { code: 'forbidden' })
          : result.kind === 'not_found' ? json(404, { code: 'not_found' }) : unavailable();
      }),
    },
    {
      // The agent's owner or the channel creator; agents hold no human session, so they never reach this (#1396).
      path: '/api/human/channels/remove-agent', methods: post,
      handle: request => withServices(request, async ({ auth, administration }) => {
        const principal = await authorized(auth, request);
        if (isResponse(principal)) return principal;
        if (!administration) return unavailable('feature_unavailable');
        const value = await readJsonObject(request);
        if (!value || !hasExactKeys(value, ['roomId', 'userId']) || typeof value.userId !== 'string'
          || !/^@[^\s:]{1,255}:[^\s]{1,255}$/u.test(value.userId)) return json(400, { code: 'invalid_request' });
        const roomId = decodeRoomId(value.roomId);
        if (!roomId.ok) return json(400, { code: 'invalid_request' });
        const result = await administration.removeAgent(principal, roomId.value, value.userId);
        return result.kind === 'ok' ? json(200, { kind: 'ok' }) : result.kind === 'forbidden' ? json(403, { code: 'forbidden' })
          : result.kind === 'not_found' ? json(404, { code: 'not_found' }) : unavailable();
      }),
    },
    {
      path: MATRIX_SESSION_PATH,
      methods: post,
      handle: request => withServices(request, async ({ auth, messaging }) => {
        if (!messaging) return unavailable('feature_unavailable');
        const authority = await authorized(auth, request);
        if (isResponse(authority)) return authority;
        const value = await readJsonObject(request);
        if (value === null || !hasExactKeys(value, ['deviceId'])) return json(400, { code: 'invalid_request' });
        const deviceId = decodeDeviceId(value.deviceId);
        if (!deviceId.ok) return json(400, { code: 'invalid_request' });
        const result = await messaging.issue(authority, deviceId.value);
        return result.kind === 'ok' ? json(200, { session: result.session }) : unavailable();
      }),
    },
    {
      // A human linking two devices, neither of which holds the account's keys any more, approves on one of them.
      // That browser makes new keys and publishes the public halves here.
      path: SIGNING_KEYS_PATH,
      methods: post,
      handle: request => withServices(request, async ({ auth, messaging }) => {
        if (!messaging) return unavailable('feature_unavailable');
        const authority = await authorized(auth, request);
        if (isResponse(authority)) return authority;
        const keys = signingKeys(await readJsonObject(request));
        if (keys === null) return json(400, { code: 'invalid_request' });
        const result = await messaging.replaceSigningKeys(authority, keys);
        return result.kind === 'ok' ? json(200, { kind: 'ok' }) : unavailable();
      }),
    },
    {
      path: MATRIX_PARTICIPANTS_PATH,
      methods: post,
      handle: async request => {
        const response = await withServices(request, async ({ auth, messaging, verifyBrowserSender }) => {
        if (!messaging) return localParticipantStage(unavailable('feature_unavailable'), 'feature_unavailable');
        const authority = await authorized(auth, request);
        if (isResponse(authority)) return localParticipantStage(authority, 'authorization');
        const value = await readJsonObject(request);
        if (value === null || !(hasExactKeys(value, ['userIds'])
          || hasExactKeys(value, ['userIds', 'roomId', 'deviceId', 'matrixAccessToken'])
          || hasExactKeys(value, ['userIds', 'roomId', 'targetParticipantIds', 'deviceId', 'matrixAccessToken'])) || !Array.isArray(value.userIds)
          || value.userIds.length > 100 || value.userIds.some(userId => typeof userId !== 'string' || userId.length > 255)) {
          return json(400, { code: 'invalid_request' });
        }
        const roomId = value.roomId === undefined ? null : decodeRoomId(value.roomId);
        if (roomId !== null && !roomId.ok) return json(400, { code: 'invalid_request' });
        const deviceId = roomId === null ? null : decodeDeviceId(value.deviceId);
        if (deviceId !== null && (!deviceId.ok || typeof value.matrixAccessToken !== 'string'
          || value.matrixAccessToken.length < 16 || value.matrixAccessToken.length > 4096)) return json(400, { code: 'invalid_request' });
        const targets = value.targetParticipantIds === undefined ? [] : Array.isArray(value.targetParticipantIds) ? value.targetParticipantIds.map(decodeParticipantId) : null;
        if (targets === null || targets.length > 100 || targets.some(target => !target.ok)) return json(400, { code: 'invalid_request' });
        const targetIds = targets.flatMap(target => target.ok ? [target.value] : []);
        if (roomId !== null && (!verifyBrowserSender || deviceId === null || !deviceId.ok)) return unavailable();
        const verified = roomId === null ? null : await verifyBrowserSender!(authority, deviceId!.value, value.matrixAccessToken as string);
        if (roomId !== null && !verified) return json(403, { code: 'device_unverified' });
        const result = roomId === null ? await messaging.resolveParticipants(value.userIds as string[])
          : await messaging.resolveRoomParticipants(authority.ownerId, roomId.value, value.userIds as string[], undefined, targetIds,
            { matrixUserId: verified!.matrixUserId, accessToken: value.matrixAccessToken as string });
        if (result.kind === 'forbidden') return json(403, { code: 'forbidden' });
        return result.kind === 'ok' ? json(200, { participants: result.participants })
          : localParticipantStage(unavailable(), 'participant_unavailable',
            'localDiagnostic' in result ? result.localDiagnostic : undefined);
        });
        return localParticipantStage(response, 'service_loader');
      },
    },
  ]);
}

function withCookies(response: Response, cookies: readonly string[]): Response {
  if (cookies.length === 0) return response;
  const headers = new Headers(response.headers);
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Runtime discovery entry point. KHA-132 deliberately fails closed until the
 * deployment composition owner injects the validated Matrix/OIDC services.
 */
const loadProductionServices = createProductionHumanServiceLoader();

export type HumanHandlerDependencies = Readonly<{
  /** Authenticated channel-link resolution and personal link issuance. */
  channelLink?: () => readonly RouteRegistration[];
}>;

export function registerHumanHandlers(dependencies?: HumanHandlerDependencies): readonly RouteRegistration[] {
  return Object.freeze([
    ...createHumanHandlers(loadProductionServices, stage => console.warn('Khala auth callback', JSON.stringify({ stage }))),
    ...(dependencies?.channelLink?.() ?? []),
  ]);
}
