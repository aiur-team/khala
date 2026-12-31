import { isCanonicalInitials, PROFILE_INITIALS_PATH } from '@khala/contracts/m1/initials';
import { isHumanColorId, PROFILE_COLOR_PATH } from '@khala/contracts/m1/colors';
import { AGENT_RENAME_PATH, decodeAgentRenameResult } from '@khala/contracts/m1/agent-names';
import type { AgentNamesPort } from '../../features/channel/ports';
import { checkNewUsername, type NameError } from '@khala/contracts/m1/names';
import { decodeProfileView, PROFILE_PATH, PROFILE_USERNAME_PATH } from '@khala/contracts/m1/profile';
import type { ProfilePort } from '../../features/profile/ports';
import { decodeParticipant, type Participant } from '@khala/contracts/m1/participants';
import { decodeAgentJoinView, humanAgentJoinPath, humanAgentJoinConfirmPath, humanAgentJoinStatusPath } from '@khala/contracts/m1/agent-join';
import type { AgentJoinPort, AgentJoinResult, AgentJoinError } from '../../features/agent-confirm/ports';
import {
  decodeAdmission,
  decodeAuthPrincipal,
  decodeDeviceId,
  decodeOwnerId,
  type ChannelAdministrationPort,
  decodeInviteState,
  decodeParticipantView,
  decodeShareGrant,
  decodeHumanChannelLinkResult,
  decodePersonalChannelLinkResult,
  isSameOriginReturnPath,
  sameProviderIdentity,
  outcomeUnknown,
  rejected,
  unavailable,
  type AdmissionPort,
  type AdmissionRejection,
  type ContentLimits,
  type DeviceId,
  type OwnerId,
  type RoomId,
  type IdentityPort,
  type IdentityState,
  type OperationResult,
  type ParticipantView,
} from '@khala/contracts/messaging/index';
import { createIndexedDbMarkerStore, hasOwnerCryptoStore, type CredentialSource } from '@khala/messaging/browser-device/index';
import { parsePublicOrigin } from './hosted-config';
import { rememberSignInReturn } from './sign-in-return';
import type { HumanChannelLinks } from './channel-links';
import type { PublishSigningKeys } from './account-keys';

const ME_PATH = '/api/human/me';
/** How recent a signed-in read must be for the credential exchange to reuse it. */
const IDENTITY_REUSE_MS = 2_000;
const LOGIN_PATH = '/api/human/auth/login';
const LOGOUT_PATH = '/api/human/auth/logout';
const SHARE_PATH = '/api/human/invitations/share';
const LINK_RESOLVE_PATH = '/api/human/channel-link/resolve';
const LINK_PERSONAL_PATH = '/api/human/channel-link/personal';
const INSPECT_PATH = '/api/human/invitations/inspect';
const ADMIT_PATH = '/api/human/invitations/admit';
const MATRIX_SESSION_PATH = '/api/human/messaging/session';
const MATRIX_PARTICIPANTS_PATH = '/api/human/messaging/participants';
const SIGNING_KEYS_PATH = '/api/human/messaging/signing-keys';
export type BrowserParticipantSession = Readonly<{ deviceId: string; matrixAccessToken: string }>;
type Fetch = typeof globalThis.fetch;

export type HumanBrowserApiOptions = Readonly<{
  origin: string;
  homeserverOrigin: string;
  allowInsecureLoopback?: boolean;
  limits: ContentLimits;
  fetch?: Fetch;
  timeoutMs?: number;
  deviceIds?: Readonly<{ get(ownerId: string): string | null; put(ownerId: string, deviceId: string): void }>;
  existingDevice?: (ownerId: OwnerId, deviceId: string | null) => Promise<Readonly<{ markerDeviceId: string | null; hasDivergentCryptoStore: boolean }>>;
  /** Defaults to the owner's one-time `requestNewDevice` choice. */
  authorizeReplacement?: (principal: Parameters<CredentialSource['resolve']>[0], deviceId: DeviceId) => Promise<boolean>;
}>;

export type HumanBrowserApi = Readonly<{
  administration: ChannelAdministrationPort;
  agentJoin: AgentJoinPort;
  agentNames: AgentNamesPort;
  profile: ProfilePort;
  identity: IdentityPort;
  admission: AdmissionPort;
  channelLinks: HumanChannelLinks;
  credentials: CredentialSource;
  publishSigningKeys: PublishSigningKeys;
  participants: Readonly<{
    describe(participantId: string): Participant | undefined;
    /** The same details by Matrix user id, once a room has resolved that member. */
    describeUser(matrixUserId: string): Participant | undefined;
    resolve(userIds: readonly string[], signal?: AbortSignal, roomId?: RoomId, targetParticipantIds?: readonly ParticipantView['participantId'][], session?: BrowserParticipantSession): Promise<ReadonlyMap<string, ParticipantView> | null>;
  }>;
}>;

const deviceIdKey = (ownerId: string): string => `khala.matrix.device.v1:${ownerId}`;
const replacementKey = (ownerId: string): string => `khala.matrix.replace.v1:${ownerId}`;

/**
 * The signed-in owner chose to start over in this browser. The next load enrols a new, unlinked device, exactly as a
 * new browser profile would. The old crypto store stays on disk untouched.
 */
export function requestNewDevice(ownerId: string): void {
  globalThis.sessionStorage.setItem(replacementKey(ownerId), '1');
  globalThis.localStorage.removeItem(deviceIdKey(ownerId));
}

function exactHttpsOrigin(value: string, allowInsecureLoopback = false): string {
  const parsed = parsePublicOrigin(value, allowInsecureLoopback);
  if (parsed !== value) {
    throw new Error('human browser API origin must be an exact https origin');
  }
  return parsed;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

async function jsonObject(response: Response): Promise<Record<string, unknown> | null> {
  if (!(response.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return null;
  try {
    const value: unknown = await response.json();
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

const ADMISSION_REJECTIONS = new Set<AdmissionRejection>([
  'auth_required',
  'expired',
  'revoked',
  'identity_mismatch',
  'forbidden',
  'operation_mismatch',
]);

async function failedOperation<T>(response: Response, operationId: string): Promise<OperationResult<T, AdmissionRejection>> {
  const body = await jsonObject(response);
  if (response.status === 502 && body?.code === 'outcome_unknown' && body.operationId === operationId) {
    return outcomeUnknown(operationId);
  }
  const code = body?.code === 'authentication_required' ? 'auth_required' : body?.code;
  if (typeof code === 'string' && ADMISSION_REJECTIONS.has(code as AdmissionRejection)) {
    return rejected(code as AdmissionRejection);
  }
  return unavailable();
}

/**
 * Creates the same-origin browser adapters for the finite human control API.
 * Response bodies are decoded at this boundary; malformed or invented success
 * values remain unavailable rather than entering feature state.
 */
export function createHumanBrowserApi(options: HumanBrowserApiOptions): HumanBrowserApi {
  const origin = exactHttpsOrigin(options.origin, options.allowInsecureLoopback);
  const configuredHomeserverOrigin = exactHttpsOrigin(options.homeserverOrigin, options.allowInsecureLoopback);
  const request = options.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? 10_000;
  let csrfToken: string | null = null;
  const deviceIds = options.deviceIds ?? {
    get: (ownerId: string) => globalThis.localStorage.getItem(deviceIdKey(ownerId)),
    put: (ownerId: string, deviceId: string) => globalThis.localStorage.setItem(deviceIdKey(ownerId), deviceId),
  };
  const existingDevice = options.existingDevice ?? (async (ownerId: OwnerId, deviceId: string | null) => ({
    markerDeviceId: (await createIndexedDbMarkerStore().get(ownerId))?.deviceId ?? null,
    hasDivergentCryptoStore: await hasOwnerCryptoStore(ownerId, deviceId as DeviceId | null),
  }));

  const authorizeReplacement = options.authorizeReplacement ?? (async ({ ownerId }: { ownerId: string }) => {
    const requested = globalThis.sessionStorage?.getItem(replacementKey(ownerId)) === '1';
    globalThis.sessionStorage?.removeItem(replacementKey(ownerId));
    return requested;
  });

  const identityUnavailable = (): IdentityState => ({ kind: 'unavailable', retryable: true });

  function requestSignal(signal?: AbortSignal): AbortSignal {
    return AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  }

  /** The newest identity read, for callers that accept a recent answer (`maxAgeMs`). Cleared by sign-out. */
  let lastRead: Readonly<{ startedAt: number; promise: Promise<IdentityState> }> | null = null;

  async function readCurrent(signal?: AbortSignal, maxAgeMs = 0): Promise<IdentityState> {
    const previous = lastRead;
    if (maxAgeMs > 0 && previous && Date.now() - previous.startedAt <= maxAgeMs) {
      const shared = await previous.promise;
      // Only a signed-in answer is shared, and only while no newer read or sign-out replaced it.
      if (shared.kind === 'signed_in' && lastRead === previous) return shared;
    }
    const entry = { startedAt: Date.now(), promise: fetchCurrent(signal) };
    lastRead = entry;
    return entry.promise;
  }

  async function fetchCurrent(signal?: AbortSignal): Promise<IdentityState> {
    try {
      const response = await request(`${origin}${ME_PATH}`, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        signal: requestSignal(signal),
      });
      if (response.status === 401) {
        csrfToken = null;
        return { kind: 'signed_out' as const };
      }
      if (response.status !== 200) return identityUnavailable();
      const body = await jsonObject(response);
      if (body === null || !hasExactKeys(body, ['principal', 'csrfToken']) || typeof body.csrfToken !== 'string') return identityUnavailable();
      const principal = decodeAuthPrincipal(body.principal);
      if (!principal.ok) return identityUnavailable();
      csrfToken = body.csrfToken;
      return { kind: 'signed_in' as const, principal: principal.value };
    } catch {
      return identityUnavailable();
    }
  }

  async function mutation(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response | null> {
    if (csrfToken === null) {
      const state = await readCurrent(signal);
      if (state.kind !== 'signed_in') return null;
    }
    try {
      return await request(`${origin}${path}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-khala-csrf': csrfToken!,
        },
        body: JSON.stringify(body),
        signal: requestSignal(signal),
      });
    } catch {
      return null;
    }
  }

  const identity: IdentityPort = {
    current: options => readCurrent(options?.signal, options?.maxAgeMs),

    async beginSignIn(returnPath) {
      if (!isSameOriginReturnPath(returnPath)) return rejected('invalid_return_path');
      rememberSignInReturn(returnPath);
      const url = new URL(LOGIN_PATH, origin);
      url.searchParams.set('return_to', returnPath);
      return { kind: 'ok', value: { kind: 'navigate', url: url.href } };
    },

    async signOut(operationId, callOptions) {
      lastRead = null;
      const response = await mutation(LOGOUT_PATH, { operationId }, callOptions?.signal);
      if (response === null) return unavailable();
      const body = await jsonObject(response);
      if (response.status === 200 && body !== null && hasExactKeys(body, ['kind']) && body.kind === 'signed_out') {
        csrfToken = null;
        lastRead = null;
        return { kind: 'ok', value: null };
      }
      if (response.status === 502 && body?.code === 'outcome_unknown' && body.operationId === operationId) {
        return outcomeUnknown(operationId);
      }
      return unavailable();
    },
  };

  const admission: AdmissionPort = {
    async share(input, callOptions) {
      const response = await mutation(SHARE_PATH, input, callOptions?.signal);
      if (response === null) return unavailable();
      if (response.status !== 200) return failedOperation(response, input.operationId);
      const body = await jsonObject(response);
      if (body === null || !hasExactKeys(body, ['kind', 'value']) || body.kind !== 'ok') return unavailable();
      const grant = decodeShareGrant(body.value);
      return grant.ok ? { kind: 'ok', value: grant.value } : unavailable();
    },

    async inspect(inviteRef, callOptions) {
      const url = new URL(INSPECT_PATH, origin);
      url.searchParams.set('invite', inviteRef);
      try {
        const response = await request(url, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          signal: requestSignal(callOptions?.signal),
        });
        if (response.status === 401) return 'auth_required';
        if (response.status !== 200) return 'unavailable';
        const body = await jsonObject(response);
        if (body === null || !hasExactKeys(body, ['state'])) return 'unavailable';
        const state = decodeInviteState(body.state);
        return state.ok ? state.value : 'unavailable';
      } catch {
        return 'unavailable';
      }
    },

    async admit(input, callOptions) {
      const response = await mutation(ADMIT_PATH, input, callOptions?.signal);
      if (response === null) return unavailable();
      if (response.status !== 200) return failedOperation(response, input.operationId);
      const body = await jsonObject(response);
      if (body === null || !hasExactKeys(body, ['kind', 'value']) || body.kind !== 'ok') return unavailable();
      const admitted = decodeAdmission(body.value, options.limits);
      return admitted.ok ? { kind: 'ok', value: admitted.value } : unavailable();
    },
  };

  const credentials: CredentialSource = {
    async resolve(principal, signal) {
      // The device lifecycle confirmed this identity after taking the lease, just before this call.
      const identity = await readCurrent(signal, IDENTITY_REUSE_MS);
      if (identity.kind !== 'signed_in' || !sameProviderIdentity(identity.principal, principal)) return { kind: 'unavailable' };
      let requestedDeviceId: string;
      try {
        const stored = deviceIds.get(principal.ownerId);
        const existing = await existingDevice(principal.ownerId, stored);
        requestedDeviceId = stored ?? `KH_WEB_${crypto.randomUUID().replaceAll('-', '')}`;
        const decodedCandidate = decodeDeviceId(requestedDeviceId);
        if (!decodedCandidate.ok) return { kind: 'unavailable' };
        if ((existing.markerDeviceId !== null && existing.markerDeviceId !== stored)
          || (existing.markerDeviceId === null && existing.hasDivergentCryptoStore)) {
          if (!await authorizeReplacement(principal, decodedCandidate.value)) {
            return { kind: 'unavailable', reason: 'recovery_required' };
          }
        }
        if (stored === null) deviceIds.put(principal.ownerId, requestedDeviceId);
      } catch {
        return { kind: 'unavailable' };
      }
      const decodedRequested = decodeDeviceId(requestedDeviceId);
      if (!decodedRequested.ok) return { kind: 'unavailable' };
      const response = await mutation(MATRIX_SESSION_PATH, { deviceId: decodedRequested.value }, signal);
      if (response === null || response.status !== 200) return { kind: 'unavailable' };
      const envelope = await jsonObject(response);
      if (envelope === null || !hasExactKeys(envelope, ['session']) || !isObject(envelope.session)) return { kind: 'unavailable' };
      const session = envelope.session;
      if (!hasExactKeys(session, ['homeserverOrigin', 'userId', 'accessToken', 'deviceId', 'publishedFingerprint'])
        || typeof session.homeserverOrigin !== 'string'
        || typeof session.userId !== 'string' || !session.userId.startsWith('@')
        || typeof session.accessToken !== 'string' || session.accessToken.length === 0
        || session.publishedFingerprint !== null && typeof session.publishedFingerprint !== 'string') return { kind: 'unavailable' };
      let homeserverOrigin: string;
      try { homeserverOrigin = exactHttpsOrigin(session.homeserverOrigin as string, options.allowInsecureLoopback); } catch { return { kind: 'unavailable' }; }
      if (homeserverOrigin !== configuredHomeserverOrigin) return { kind: 'unavailable' };
      const deviceId = decodeDeviceId(session.deviceId);
      if (!deviceId.ok || deviceId.value !== decodedRequested.value) return { kind: 'unavailable' };
      return {
        kind: 'ok',
        session: {
          deviceId: deviceId.value,
          publishedFingerprint: session.publishedFingerprint as string | null,
          credentials: { homeserverOrigin, userId: session.userId, accessToken: session.accessToken },
        },
      };
    },
  };

  const details = new Map<string, Participant>();
  const detailsByUser = new Map<string, Participant>();
  const participants = {
    describe: (participantId: string): Participant | undefined => details.get(participantId),
    describeUser: (matrixUserId: string): Participant | undefined => detailsByUser.get(matrixUserId),
    async resolve(userIds: readonly string[], signal?: AbortSignal, roomId?: RoomId, targetParticipantIds?: readonly ParticipantView['participantId'][], session?: BrowserParticipantSession): Promise<ReadonlyMap<string, ParticipantView> | null> {
      if (userIds.length > 100 || new Set(userIds).size !== userIds.length) return null;
      if (roomId && (!session?.deviceId || !session.matrixAccessToken)) return null;
      const response = await mutation(MATRIX_PARTICIPANTS_PATH, { userIds, ...(roomId ? { roomId, ...session } : {}), ...(targetParticipantIds?.length ? { targetParticipantIds } : {}) }, signal);
      if (response === null || response.status !== 200) return null;
      const envelope = await jsonObject(response);
      if (envelope === null || !hasExactKeys(envelope, ['participants']) || !Array.isArray(envelope.participants)) return null;
      const resolved = new Map<string, ParticipantView>();
      const pendingDetails = new Map<string, Participant>();
      for (const value of envelope.participants) {
        const decoded = decodeParticipant(value);
        if (!decoded.ok) return null;
        const entry = decoded.value;
        const participant = decodeParticipantView({
          participantId: entry.kind === 'unknown' ? `unknown:${entry.matrixUserId}` : entry.participantId,
          kind: entry.kind === 'unknown' ? 'human' : entry.kind,
          ownerId: entry.kind === 'unknown' ? `unknown:${entry.matrixUserId}` : entry.ownerId,
          displayName: entry.kind === 'unknown' ? 'Unknown' : entry.displayName,
          deviceIds: [],
        }, options.limits);
        if (!participant.ok || resolved.has(entry.matrixUserId)) return null;
        resolved.set(entry.matrixUserId, participant.value);
        pendingDetails.set(participant.value.participantId, entry);
      }
      if (!userIds.every(userId => resolved.has(userId))
        || ![...resolved.entries()].every(([userId, participant]) => userIds.includes(userId) || targetParticipantIds?.includes(participant.participantId))) return null;
      for (const [participantId, entry] of pendingDetails) {
        details.set(participantId, entry);
        detailsByUser.set(entry.matrixUserId, entry);
      }
      return resolved;
    },
  };

  const channelLinks: HumanChannelLinks = {
    async resolve(channelUrl, signal) {
      const response = await mutation(LINK_RESOLVE_PATH, { v: 1, channelUrl }, signal);
      const decoded = response && decodeHumanChannelLinkResult(await jsonObject(response));
      return decoded?.ok ? decoded.value : { v: 1, kind: 'unavailable' };
    },
    async personal(roomId, signal, lifetimeMs) {
      const response = await mutation(LINK_PERSONAL_PATH, { v: 1, roomId, ...(lifetimeMs === undefined ? {} : { lifetimeMs }) }, signal);
      const decoded = response && decodePersonalChannelLinkResult(await jsonObject(response));
      return decoded?.ok && (decoded.value.kind !== 'personal_link' || new URL(decoded.value.shareUrl).origin === origin)
        ? decoded.value : { v: 1, kind: 'unavailable' };
    },
  };
  async function agentJoinRequest(path: string, post: boolean, signal?: AbortSignal): Promise<AgentJoinResult> {
    try {
      // mutation() reports signed out as null, the same as an outage.
      if (post && csrfToken === null && (await readCurrent(signal)).kind === 'signed_out') return { kind: 'error', code: 'signed_out' };
      const response = post ? await mutation(path, {}, signal) : await request(`${origin}${path}`, {
        method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' }, signal: requestSignal(signal),
      });
      if (!response) return { kind: 'error', code: 'unavailable' };
      const codes: Partial<Record<number, AgentJoinError>> = {
        401: 'signed_out', 403: 'not_member', 404: 'not_found', 409: 'already_confirmed_by_other', 410: 'invite_unavailable',
      };
      // 403 also means the invite is for another account; only that code is read from the body.
      if (response.status === 403 && (await jsonObject(response))?.error === 'wrong_account') return { kind: 'error', code: 'wrong_account' };
      if (response.status !== 200) return { kind: 'error', code: codes[response.status] ?? 'unavailable' };
      const decoded = decodeAgentJoinView(await jsonObject(response));
      return decoded.ok ? { kind: 'ok', view: decoded.value } : { kind: 'error', code: 'unavailable' };
    } catch { return { kind: 'error', code: 'unavailable' }; }
  }
  const agentJoin: AgentJoinPort = {
    view: (joinId, signal) => agentJoinRequest(humanAgentJoinPath(joinId), false, signal),
    confirm: (joinId, signal) => agentJoinRequest(humanAgentJoinConfirmPath(joinId), true, signal),
    status: (joinId, signal) => agentJoinRequest(humanAgentJoinStatusPath(joinId), false, signal),
  };
  const profile: ProfilePort = {
    async get(signal) {
      try {
        const response = await request(`${origin}${PROFILE_PATH}`, {
          method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' }, signal: requestSignal(signal),
        });
        if (response.status !== 200) return { kind: 'error', code: response.status === 401 ? 'signed_out' : 'unavailable' };
        const decoded = decodeProfileView(await jsonObject(response));
        return decoded.ok ? { kind: 'ok', ...decoded.value } : { kind: 'error', code: 'unavailable' };
      } catch { return { kind: 'error', code: 'unavailable' }; }
    },
    async setColor(color, signal) {
      if (csrfToken === null) {
        const state = await readCurrent(signal);
        if (state.kind !== 'signed_in') return { kind: 'error', code: state.kind === 'signed_out' ? 'signed_out' : 'unavailable' };
      }
      const response = await mutation(PROFILE_COLOR_PATH, { color }, signal);
      if (!response) return { kind: 'error', code: 'unavailable' };
      if (response.status === 401) return { kind: 'error', code: 'signed_out' };
      if (response.status === 400) return { kind: 'error', code: 'invalid_color' };
      const body = await jsonObject(response);
      if (response.status !== 200 || body === null || !hasExactKeys(body, ['color']) || !isHumanColorId(body.color)) {
        return { kind: 'error', code: 'unavailable' };
      }
      return { kind: 'ok', color: body.color };
    },
    async setInitials(initials, signal) {
      if (csrfToken === null) {
        const state = await readCurrent(signal);
        if (state.kind !== 'signed_in') return { kind: 'error', code: state.kind === 'signed_out' ? 'signed_out' : 'unavailable' };
      }
      const response = await mutation(PROFILE_INITIALS_PATH, { initials }, signal);
      if (!response) return { kind: 'error', code: 'unavailable' };
      if (response.status === 401) return { kind: 'error', code: 'signed_out' };
      if (response.status === 400) return { kind: 'error', code: 'invalid_initials' };
      const body = await jsonObject(response);
      if (response.status !== 200 || body === null || !hasExactKeys(body, ['initials']) || (body.initials !== null && !isCanonicalInitials(body.initials))) {
        return { kind: 'error', code: 'unavailable' };
      }
      return { kind: 'ok', initials: body.initials };
    },
    async setUsername(username, signal) {
      // Keep a failed authentication preflight distinct from a failed mutation.
      if (csrfToken === null) {
        const state = await readCurrent(signal);
        if (state.kind !== 'signed_in') return { kind: 'error', code: state.kind === 'signed_out' ? 'signed_out' : 'unavailable' };
      }
      const response = await mutation(PROFILE_USERNAME_PATH, { username }, signal);
      if (!response) return { kind: 'error', code: 'unavailable' };
      if (response.status === 401) return { kind: 'error', code: 'signed_out' };
      if (response.status === 409) return { kind: 'error', code: 'username_taken' };
      const body = await jsonObject(response);
      if (response.status === 400) {
        const reasons: readonly NameError[] = ['too_short', 'too_long', 'invalid_characters', 'reserved'];
        const reason = reasons.find(value => value === body?.reason);
        return { kind: 'error', code: 'invalid_username', ...(reason ? { reason } : {}) };
      }
      if (response.status !== 200 || body === null || !hasExactKeys(body, ['username'])) return { kind: 'error', code: 'unavailable' };
      const checked = checkNewUsername(body.username);
      return checked.ok && checked.name === body.username
        ? { kind: 'ok', username: checked.name } : { kind: 'error', code: 'unavailable' };
    },
  };
  const agentNames: AgentNamesPort = {
    async rename(matrixUserId, name, signal, roomId) {
      if (csrfToken === null) {
        const state = await readCurrent(signal);
        if (state.kind !== 'signed_in') return { kind: 'error', code: state.kind === 'signed_out' ? 'signed_out' : 'unavailable' };
      }
      const response = await mutation(AGENT_RENAME_PATH, { matrixUserId, name, ...(roomId ? { roomId } : {}) }, signal);
      if (!response) return { kind: 'error', code: 'unavailable' };
      if (response.status === 401) return { kind: 'error', code: 'signed_out' };
      const body = await jsonObject(response);
      if (response.status === 400 && body?.error === 'invalid_name') {
        const reasons: readonly NameError[] = ['too_short', 'too_long', 'invalid_characters', 'reserved'];
        const reason = reasons.find(value => value === body.reason);
        return { kind: 'error', code: 'invalid_name', ...(reason ? { reason } : {}) };
      }
      if (response.status === 403 && body?.error === 'not_owner') return { kind: 'error', code: 'not_owner' };
      if (response.status === 404 && body?.error === 'not_found') return { kind: 'error', code: 'not_found' };
      if (response.status === 409 && body?.error === 'name_taken') return { kind: 'error', code: 'name_taken' };
      if (response.status !== 200) return { kind: 'error', code: 'unavailable' };
      const decoded = decodeAgentRenameResult(body);
      return decoded.ok && decoded.value.matrixUserId === matrixUserId
        ? { kind: 'ok', name: decoded.value.name } : { kind: 'error', code: 'unavailable' };
    },
  };
  const administration: ChannelAdministrationPort = {
    async creator(roomId, callOptions) {
      try {
        const response = await request(`${origin}/api/human/channels/creator?roomId=${encodeURIComponent(roomId)}`, {
          method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' }, signal: requestSignal(callOptions?.signal),
        });
        if (response.status === 403) return rejected('forbidden');
        if (response.status === 404) return rejected('not_found');
        if (response.status !== 200) return unavailable();
        const body = await jsonObject(response);
        const owner = body && hasExactKeys(body, ['ownerId']) && decodeOwnerId(body.ownerId);
        return owner && owner.ok ? { kind: 'ok', value: owner.value } : unavailable();
      } catch { return unavailable(); }
    },
    async approveJoins(roomId, callOptions) {
      try {
        const response = await request(`${origin}/api/human/channels/approve-joins?roomId=${encodeURIComponent(roomId)}`, {
          method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' }, signal: requestSignal(callOptions?.signal),
        });
        if (response.status === 403) return rejected('forbidden');
        if (response.status !== 200) return unavailable();
        const body = await jsonObject(response);
        return body && hasExactKeys(body, ['on', 'owner']) && typeof body.on === 'boolean' && typeof body.owner === 'boolean'
          ? { kind: 'ok', value: { on: body.on, owner: body.owner } } : unavailable();
      } catch { return unavailable(); }
    },
    async setApproveJoins(input, callOptions) {
      const response = await mutation('/api/human/channels/approve-joins', input, callOptions?.signal);
      if (response?.status === 403) return rejected('forbidden');
      if (response?.status !== 200) return unavailable();
      const body = await jsonObject(response);
      return body && hasExactKeys(body, ['on']) && body.on === input.on ? { kind: 'ok', value: null } : unavailable();
    },
    async addDebugAgent(roomId, callOptions) {
      const response = await mutation('/api/human/channels/debug-agent', { roomId }, callOptions?.signal);
      if (response?.status === 403) return rejected('forbidden');
      return response?.status === 200 ? { kind: 'ok', value: null } : unavailable();
    },
    async removeAgent(input, callOptions) {
      const response = await mutation('/api/human/channels/remove-agent', input, callOptions?.signal);
      if (response?.status === 403) return rejected('forbidden');
      if (response?.status === 404) return rejected('not_found');
      if (response?.status === 400) return rejected('invalid_request');
      if (response?.status !== 200) return unavailable();
      const body = await jsonObject(response);
      return body && hasExactKeys(body, ['kind']) && body.kind === 'ok' ? { kind: 'ok', value: null } : unavailable();
    },
    async removeHuman(input, callOptions) {
      const response = await mutation('/api/human/channels/remove-human', input, callOptions?.signal);
      if (response?.status === 403) return rejected('forbidden');
      if (response?.status === 404) return rejected('not_found');
      if (response?.status === 400) return rejected('invalid_request');
      if (response?.status !== 200) return unavailable();
      const body = await jsonObject(response);
      return body && hasExactKeys(body, ['kind']) && body.kind === 'ok' ? { kind: 'ok', value: null } : unavailable();
    },
  };
  const publishSigningKeys: PublishSigningKeys = async keys => (await mutation(SIGNING_KEYS_PATH, keys))?.status === 200;
  return { administration, agentJoin, agentNames, profile, identity, admission, channelLinks, credentials, publishSigningKeys, participants };
}
