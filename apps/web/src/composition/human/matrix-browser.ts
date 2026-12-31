import { ownerFirstName } from '@khala/contracts/m1/participants';
import { CHANNEL_EVENT_TYPE, decodeChannelEvent, encodeChannelEvent, foldApprovals } from '@khala/contracts/m1/channel-event';
import {
  ClientEvent,
  Direction,
  EventStatus, EventType,
  Filter,
  MatrixEvent,
  MatrixEventEvent,
  MsgType,
  NotificationCountType,
  Preset,
  Room,
  RoomEvent,
  RoomMemberEvent,
  RoomStateEvent,
  SyncState,
  Visibility,
  createClient,
  type MatrixClient,
  type RoomMember,
  type EventTimeline,
} from 'matrix-js-sdk';
import { CryptoEvent, DecryptionFailureCode, EventShieldReason, type CryptoApi } from 'matrix-js-sdk/lib/crypto-api';
import {
  decodeDeviceId,
  decodeRoomSummary,
  unavailable,
  type AuthPrincipal,
  type ContentLimits,
  type DeviceId,
  type DevicePort,
  type EventId,
  type IdentityPort,
  type MessageContent,
  type OwnerId,
  type ParticipantView,
  type RoomId,
  type RoomPort,
  type RoomRejection,
  type RoomSummary,
} from '@khala/contracts/messaging/index';
import { attachNameTargets } from './name-targets';
import { checkName } from '@khala/contracts/m1/names';
import { CHANNEL_COLORS_MEMBER_KEY, memberChannelColors, type ChannelColors } from '@khala/contracts/m1/colors';
import { ARCHIVED_ACCOUNT_DATA_TYPE, ARCHIVED_MEMBER_KEY, ARCHIVE_NOTICE_TYPE, memberArchived, type ArchiveNotice } from '@khala/contracts/m1/archive';
import type { ChannelNameResult, ChannelNamesPort, ChannelTitlePort, ChannelTitleResult, MediaPort, MemberPresence, TypingPort } from '../../features/channel/ports';
import { validateTitle } from '../../features/create-channel/controller';
import { encodeMessageContent, projectWireEvent } from './message-wire';
import {
  DEFAULT_IDLE_MUTE_MIN, DEFAULT_LISTENING_MODE, IDLE_MUTE_ACCOUNT_DATA_TYPE, IDLE_MUTE_CHOICES, LISTENING_MODE_COMMAND_TYPE, MODE_LOCKS_ACCOUNT_DATA_TYPE, type IdleMuteMinutes, memberListeningMode, type ListeningMode, type ListeningModeCommandContent,
} from '@khala/contracts/m1/listening-mode';
import {
  createBrowserDeviceService,
  createIndexedDbMarkerStore,
  createIndexedDbStoreFactory,
  createWebLockProvider,
  type CredentialSource,
  type DeviceEngineFactory,
  type EngineOpenInput,
} from '@khala/messaging/browser-device/index';
import {
  createRoomService,
  type ChannelService,
  type RoomJournal,
  type CreateLookup,
  type RoomSubstrate,
  type SubstrateEffect,
  type SubstrateEvent,
  type SubstrateRead,
  type SubstrateUpdate,
} from '@khala/messaging/rooms/index';
import { createBrowserRoomJournal } from './room-journal';
import { accountKeyReplacement, type PublishSigningKeys } from './account-keys';
import type { BrowserParticipantSession } from './browser-api';
import { createDeviceLink, type LinkCrypto } from './device-link-flow';
import { listenForLinkSignals } from './device-link-signals';
import { createLiveSync } from './live-sync';
import { sortConversations, type ConversationIndexPort } from './conversations';
import type { SyncStatusPort } from './sync-status';
import type { ConversationSummary } from '../../ui/conversation';

const CREATE_EVENT = 'com.aiur.khala.create.v1';

function historyDiagnostic(stage: 'history_participants' | 'history_device_info'): void {
  if (typeof window === 'undefined' ||
      (window as Window & { __khalaLocalHistoryDiagnostics?: boolean }).__khalaLocalHistoryDiagnostics !== true) return;
  window.dispatchEvent(new CustomEvent('khala:local-history-diagnostic', { detail: stage }));
}

type MatrixCredentials = Readonly<{ homeserverOrigin: string; userId: string; accessToken: string }>;
type ActiveClient = Readonly<{
  client: MatrixClient;
  principal: AuthPrincipal;
  actor: ParticipantView;
  generation: number;
}>;
type ParticipantResolver = Readonly<{
  resolve(userIds: readonly string[], signal?: AbortSignal, roomId?: RoomId, targetParticipantIds?: readonly ParticipantView['participantId'][], session?: BrowserParticipantSession): Promise<ReadonlyMap<string, ParticipantView> | null>;
}>;

function participantSession(active: ActiveClient): BrowserParticipantSession | null {
  const deviceId = active.client.getDeviceId();
  const matrixAccessToken = active.client.getAccessToken();
  return deviceId && matrixAccessToken ? { deviceId, matrixAccessToken } : null;
}

function credentials(value: unknown): MatrixCredentials | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.homeserverOrigin === 'string' && typeof candidate.userId === 'string'
    && typeof candidate.accessToken === 'string'
    ? candidate as MatrixCredentials
    : null;
}

function matrixFailure(error: unknown): RoomRejection | null {
  if (typeof error !== 'object' || error === null) return null;
  const value = error as { errcode?: unknown; httpStatus?: unknown };
  if (value.errcode === 'M_FORBIDDEN' || value.httpStatus === 403) return 'forbidden';
  if (value.errcode === 'M_NOT_FOUND' || value.httpStatus === 404) return 'not_found';
  return null;
}

function effectFailure<T>(error: unknown): SubstrateEffect<T> {
  const code = matrixFailure(error);
  return code ? { kind: 'rejected', code } : { kind: 'unknown' };
}

function readFailure<T>(error: unknown): SubstrateRead<T> {
  const code = matrixFailure(error);
  return code ? { kind: 'rejected', code } : { kind: 'unavailable' };
}

function roomSummary(room: Room, limits: ContentLimits): RoomSummary {
  const membership = room.getMyMembership();
  const base = {
    roomId: room.roomId as RoomId,
    title: room.name && room.name !== room.roomId ? room.name : null,
    membership: membership === 'join' ? 'joined' : membership === 'ban' ? 'revoked' : membership === 'leave' ? 'left' : 'joining',
    revision: room.getLastLiveEvent()?.getId() ?? `matrix:${room.roomId}`,
  };
  const decoded = decodeRoomSummary(base, limits);
  if (decoded.ok) return decoded.value;
  const withoutUntrustedTitle = decodeRoomSummary({ ...base, title: null }, limits);
  if (withoutUntrustedTitle.ok) return withoutUntrustedTitle.value;
  throw new Error('Matrix room metadata is invalid');
}

/** Preserve an existing server identity; bootstrap failures never block device start. */
export async function ensureCrossSigning(
  crypto: Pick<CryptoApi, 'getCrossSigningStatus' | 'userHasCrossSigningKeys' | 'bootstrapCrossSigning'>,
  userId: string,
  signal?: AbortSignal,
): Promise<'present' | 'foreign' | 'bootstrapped' | 'failed'> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 10_000);
  const bounded = AbortSignal.any([deadline.signal, ...(signal ? [signal] : [])]);
  let onAbort: () => void = () => {};
  try {
    bounded.throwIfAborted();
    const aborted = new Promise<'failed'>(resolve => {
      onAbort = () => resolve('failed');
      bounded.addEventListener('abort', onAbort, { once: true });
    });
    const bootstrap = async (): Promise<'present' | 'foreign' | 'bootstrapped'> => {
      const status = await crypto.getCrossSigningStatus();
      bounded.throwIfAborted();
      const cached = status.privateKeysCachedLocally;
      if (cached.masterKey && cached.selfSigningKey && cached.userSigningKey) return 'present';
      const serverHasKeys = await crypto.userHasCrossSigningKeys(userId, true);
      bounded.throwIfAborted();
      if (serverHasKeys) return 'foreign';
      await crypto.bootstrapCrossSigning({ authUploadDeviceSigningKeys: async (f) => {
        bounded.throwIfAborted();
        await f(null);
      } });
      bounded.throwIfAborted();
      return 'bootstrapped';
    };
    return await Promise.race([bootstrap(), aborted]);
  } catch {
    return 'failed';
  } finally {
    clearTimeout(timer);
    bounded.removeEventListener('abort', onAbort);
  }
}

/** The SDK's MSC4268 sender. Public on the rust backend `getCrypto()` returns, though not on `CryptoApi`. */
export type HistorySharer = Readonly<{
  shareRoomHistoryWithUser(roomId: string, userId: string): Promise<void>;
  getUserVerificationStatus(userId: string): Promise<{ isVerified(): boolean }>;
}>;
/** An agent this device could not hand earlier messages to, because the device is not verified yet. */
export type UnsharedHistory = Readonly<{ roomId: string; userId: string; name: string }>;
/** An agent accepts a key bundle only within 24 h of its join (matrix-js-sdk MAX_INVITE_ACCEPTANCE_MS_FOR_KEY_BUNDLE). */
const HISTORY_SHARE_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Hands this device's channel history to each agent this user added (MSC4268), since the control server's
 * invite carries no keys. Covers the live invite and, on a later load, a recent join stamped `com.khala.invited_by`.
 * The SDK silently sends nothing unless its own cross-signing identity verified this device (#1474), so an
 * unverified device reports those agents through `onUnshared` and shares once device approval verifies it.
 * Keys travel Olm-encrypted; the server sees ciphertext.
 */
export function shareHistoryWithAddedAgents(client: Pick<MatrixClient, 'getRooms' | 'getUserId' | 'on' | 'off'>,
  crypto: HistorySharer, now: () => number = Date.now,
  onUnshared: (agents: readonly UnsharedHistory[]) => void = () => undefined): () => void {
  const me = client.getUserId();
  const shared = new Set<string>(); // Shared, or a share in flight.
  const unshared = new Map<string, UnsharedHistory>();
  let stopped = false;
  const share = async (key: string, agent: UnsharedHistory) => {
    shared.add(key);
    try {
      // The same check the SDK makes before it would otherwise return without sending.
      if (!(await crypto.getUserVerificationStatus(me!)).isVerified()) {
        shared.delete(key);
        if (!stopped && !unshared.has(key)) { unshared.set(key, agent); onUnshared([...unshared.values()]); }
        return;
      }
      await crypto.shareRoomHistoryWithUser(agent.roomId, agent.userId);
      if (unshared.delete(key) && !stopped) onUnshared([...unshared.values()]);
    } catch { shared.delete(key); }
  };
  const consider = (roomId: string, member: RoomMember) => {
    const event = member.events.member;
    if (!me || !event || !AGENT_USER_ID.test(member.userId) || now() - event.getTs() > HISTORY_SHARE_WINDOW_MS) return;
    const addedByMe = member.membership === 'invite' ? event.getSender() === me
      : member.membership === 'join' && event.getContent()['com.khala.invited_by'] === me;
    const key = `${roomId}\0${member.userId}`;
    if (!addedByMe || shared.has(key)) return;
    void share(key, { roomId, userId: member.userId, name: senderLabel(conversationMember(member.userId, member.name)) });
  };
  for (const room of client.getRooms()) {
    if (room.getMyMembership() === 'join') for (const member of room.getMembers()) consider(room.roomId, member);
  }
  const changed = (_event: MatrixEvent, member: RoomMember) => consider(member.roomId, member);
  // Device approval (#1420) verifies this device's own identity; then share what waited.
  const trusted = (userId: string, status: { isVerified(): boolean }) => {
    if (userId !== me || !status.isVerified()) return;
    for (const [key, agent] of unshared) if (!shared.has(key)) void share(key, agent);
  };
  client.on(RoomMemberEvent.Membership, changed);
  client.on(CryptoEvent.UserTrustStatusChanged, trusted);
  return () => {
    stopped = true;
    client.off(RoomMemberEvent.Membership, changed);
    client.off(CryptoEvent.UserTrustStatusChanged, trusted);
  };
}

/** Calls `listener` when a member joins or leaves. A member seen for the first time was only loaded: a join follows an invite. */
export function observeMembership(client: Pick<MatrixClient, 'on' | 'off'>, roomId: string, listener: () => void): () => void {
  const changed = (_event: MatrixEvent, member: RoomMember, previous?: string) => {
    if (member.roomId === roomId && previous && (member.membership === 'join' || previous === 'join')) listener();
  };
  client.on(RoomMemberEvent.Membership, changed);
  return () => { client.off(RoomMemberEvent.Membership, changed); };
}

export function isPreJoinUndecryptable(event: MatrixEvent, joinTs: number | null): boolean {
  return (event.isDecryptionFailure() || event.getType() === 'm.room.encrypted')
    && (event.decryptionFailureReason === DecryptionFailureCode.HISTORICAL_MESSAGE_USER_NOT_JOINED
      || (joinTs !== null && event.getTs() < joinTs));
}

function ownJoinTs(room: Room | null, userId: string | null): number | null {
  const member = userId ? room?.getMember(userId) : null;
  return member?.membership === 'join' ? member.events.member?.getTs() ?? null : null;
}

/** The C4 agent Matrix username: `agent-<ownerHash8>-<rand6>`. */
const AGENT_USER_ID = /^@agent-[0-9a-f]{8}-[a-z0-9]{6}:/u;

type ConversationMember = NonNullable<ConversationSummary['members']>[number];

function conversationMember(userId: string, name: string | undefined): ConversationMember {
  const localpart = userId.slice(1, userId.includes(':') ? userId.indexOf(':') : undefined);
  return { id: userId, kind: AGENT_USER_ID.test(userId) ? 'agent' : 'human', displayName: name && name !== userId ? name : localpart };
}

/** A human's first name, or an agent's label (`Claude · Kevin` → `Claude`). */
function senderLabel(member: ConversationMember): string {
  const label = member.kind === 'agent' ? member.displayName.split(' · ')[0] : member.displayName.trim().split(/\s+/u)[0];
  return label?.trim() || member.displayName;
}

/** Requests in the loaded timeline that ask `viewer` and have no answer yet, by the shared rule. */
function approvalsWaiting(events: readonly MatrixEvent[], viewer: string | null): number {
  return foldApprovals(events.flatMap(event => {
    if (event.getType() !== CHANNEL_EVENT_TYPE || event.isDecryptionFailure()) return [];
    const decoded = decodeChannelEvent(event.getContent());
    return decoded.ok ? [{ eventId: event.getId() ?? '', sender: event.getSender() ?? '', at: '', content: decoded.value }] : [];
  })).filter(approval => !approval.decision && approval.to !== '' && approval.to === viewer).length;
}

/** Posts the viewer's answer to one approval request. */
export async function sendApproval(client: Pick<MatrixClient, 'getRoom' | 'sendEvent'>, roomId: string, request: string,
  decision: 'approved' | 'denied', txnId: string): Promise<'sent' | 'failed'> {
  try {
    const encoded = encodeChannelEvent({ kind: 'approval', data: { request, decision } });
    if (!encoded.ok || !client.getRoom(roomId)?.hasEncryptionStateEvent()) return 'failed';
    const send = client.sendEvent as unknown as (roomId: string, type: string, content: object, txnId: string) => Promise<unknown>;
    await send.call(client, roomId, CHANNEL_EVENT_TYPE, encoded.value, txnId);
    return 'sent';
  } catch { return 'failed'; }
}

/** Only local, joined encrypted rooms enter the owner conversation index. */
export function projectJoinedEncryptedRooms(client: Pick<MatrixClient, 'getRooms' | 'getUserId'>, limits: ContentLimits): readonly ConversationSummary[] {
  return sortConversations(client.getRooms()
    .filter(candidate => candidate.getMyMembership() === 'join' && candidate.hasEncryptionStateEvent())
    .map(candidate => {
      const summary = roomSummary(candidate, limits);
      const joinTs = ownJoinTs(candidate, client.getUserId());
      const latest = [...candidate.getLiveTimeline().getEvents()].reverse().find(event =>
        !isPreJoinUndecryptable(event, joinTs) && (
          (event.getType() === EventType.RoomMessage && event.getContent().msgtype === MsgType.Text)
          || event.getType() === 'm.room.encrypted'
          || event.isDecryptionFailure()
        ));
      const body = latest?.getType() === EventType.RoomMessage && !latest.isDecryptionFailure()
        ? latest.getClearContent()?.body : null;
      const viewer = client.getUserId();
      const latestId = latest?.getId();
      const waiting = approvalsWaiting(candidate.getLiveTimeline().getEvents(), viewer);
      const unread = viewer && latestId && candidate.hasUserReadEvent(viewer, latestId)
        ? 0 : candidate.getUnreadNotificationCount();
      const sender = latest?.getSender();
      return {
        id: summary.roomId,
        title: summary.title ?? 'Encrypted conversation',
        preview: typeof body === 'string' ? body : null,
        timestamp: latest ? new Date(latest.getTs()).toISOString() : null,
        unreadCount: Number.isSafeInteger(unread) && unread > 0 ? unread : null,
        ...(waiting ? { approvalsWaiting: waiting } : {}),
        ...(viewer && viewerArchived(candidate, viewer) ? { archived: true } : {}),
        members: candidate.getJoinedMembers()
          .filter(member => member.userId !== viewer)
          .map(member => conversationMember(member.userId, member.name)),
        ...(sender ? { lastSender: {
          label: senderLabel(conversationMember(sender, candidate.getMember(sender)?.name)),
          isViewer: sender === viewer,
        } } : {}),
      };
    }));
}

/** Persist both the fully-read marker and public receipt for the rendered event. */
export async function markMatrixRoomRead(client: Pick<MatrixClient, 'getRoom' | 'setRoomReadMarkers'>,
  roomId: RoomId, eventId: EventId): Promise<void> {
  const room = client.getRoom(roomId);
  const event = room?.getLiveTimeline().getEvents().find(candidate => candidate.getId() === eventId);
  if (!room || !event || room.getMyMembership() !== 'join') throw new Error('Read event unavailable');
  await client.setRoomReadMarkers(roomId, eventId, event);
  // Do not erase a newer arrival while the server was accepting this receipt.
  if (room.getLiveTimeline().getEvents().at(-1)?.getId() === eventId) {
    room.setUnreadNotificationCount(NotificationCountType.Total, 0);
    room.setUnreadNotificationCount(NotificationCountType.Highlight, 0);
  }
}

/** The homeserver sync is live once the initial sync lands, until it errors, reconnects or stops. */
export function isLiveSync(state: SyncState | null): boolean {
  return state === SyncState.Prepared || state === SyncState.Syncing;
}

/**
 * After a reconnect the SDK replays the backlog over several zero-timeout
 * syncs (`catchingUp`) while room keys arrive; the timeline holds until the last.
 */
export function isCatchingUp(client: Pick<MatrixClient, 'getSyncState' | 'getSyncStateData'>): boolean {
  const state = client.getSyncState();
  return state === SyncState.Reconnecting || state === SyncState.Error || state === SyncState.Catchup
    || client.getSyncStateData()?.catchingUp === true;
}

/**
 * Incremental syncs otherwise use the homeserver's default timeline limit (10
 * on Synapse), so a busy channel comes back as a gap. Larger backlogs still
 * gap and load older on scroll-up.
 */
export const SYNC_TIMELINE_LIMIT = 300;

/** Rebinds decrypt listeners as sync adds or removes events; all callbacks share the session fence. */
export function subscribeConversationIndex(client: Pick<MatrixClient, 'getRooms' | 'on' | 'off'>,
  isCurrent: () => boolean, listener: () => void): () => void {
  const observed = new Set<MatrixEvent>();
  let disposed = false;
  const onDecrypted = () => { if (!disposed && isCurrent()) listener(); };
  const bindEvents = () => {
    const available = new Set(client.getRooms()
      .filter(room => room.getMyMembership() === 'join' && room.hasEncryptionStateEvent())
      .flatMap(room => room.getLiveTimeline().getEvents()));
    for (const event of observed) {
      if (!available.has(event)) { event.off(MatrixEventEvent.Decrypted, onDecrypted); observed.delete(event); }
    }
    for (const event of available) {
      if (!observed.has(event)) { event.on(MatrixEventEvent.Decrypted, onDecrypted); observed.add(event); }
    }
  };
  const publish = () => {
    if (disposed || !isCurrent()) return;
    try { bindEvents(); } catch { /* Snapshot reports unavailable without crashing the route. */ }
    listener();
  };
  client.on(RoomEvent.Receipt, publish);
  client.on(RoomEvent.Timeline, publish);
  // A rename's `m.room.name` reaches `room.name` only after the timeline event fires.
  client.on(RoomEvent.Name, publish);
  client.on(ClientEvent.Sync, publish);
  publish();
  return () => {
    disposed = true;
    client.off(RoomEvent.Receipt, publish);
    client.off(RoomEvent.Timeline, publish);
    client.off(RoomEvent.Name, publish);
    client.off(ClientEvent.Sync, publish);
    for (const event of observed) event.off(MatrixEventEvent.Decrypted, onDecrypted);
    observed.clear();
  };
}

/**
 * Shares one index subscription and one projection per event across every subscriber (shell, room, mention
 * notifications) of the same scope. `snapshot` returns the previous array while no summary changed.
 */
export function createSharedConversationIndex<Scope extends object>(
  project: (scope: Scope) => readonly ConversationSummary[],
  subscribe: (scope: Scope, generation: number, publish: () => void) => () => void,
) {
  let last: Readonly<{ scope: Scope; key: string; value: readonly ConversationSummary[] }> | null = null;
  /** Set while an event fans out; `fresh` once a subscriber projected it, so the others reuse that projection. */
  let fanOut: { scope: Scope; fresh: boolean } | null = null;
  let shared: { scope: Scope; generation: number; listeners: Set<() => void>; dispose: () => void } | null = null;
  return {
    snapshot(scope: Scope): readonly ConversationSummary[] {
      if (fanOut?.scope === scope && fanOut.fresh && last?.scope === scope) return last.value;
      const next = project(scope);
      const key = JSON.stringify(next);
      if (last?.scope !== scope || last.key !== key) last = { scope, key, value: next };
      if (fanOut?.scope === scope) fanOut.fresh = true;
      return last.value;
    },
    subscribe(scope: Scope, generation: number, listener: () => void): () => void {
      if (shared?.scope !== scope || shared.generation !== generation) {
        const entry = { scope, generation, listeners: new Set<() => void>(), dispose: () => undefined as void };
        shared = entry;
        entry.dispose = subscribe(scope, generation, () => {
          const outer = fanOut;
          fanOut = { scope, fresh: false };
          try {
            for (const each of [...entry.listeners]) each();
          } finally {
            fanOut = outer;
            // An event raised by a subscriber (a nested fan-out) makes the outer projection stale.
            if (outer) outer.fresh = false;
          }
        });
      }
      const entry = shared;
      // Wrapped so one function subscribed twice keeps two independent subscriptions.
      const each = () => listener();
      entry.listeners.add(each);
      return () => {
        if (!entry.listeners.delete(each) || entry.listeners.size) return;
        entry.dispose();
        if (shared === entry) shared = null;
      };
    },
  };
}

/** A late Megolm key changes an existing event without adding a timeline row. */
export function subscribeRoomDecryption(client: Pick<MatrixClient, 'on' | 'off'>,
  roomId: RoomId, isCurrent: () => boolean, publish: () => void): () => void {
  const onDecrypted = (event: MatrixEvent) => {
    if (isCurrent() && event.getRoomId() === roomId) publish();
  };
  client.on(MatrixEventEvent.Decrypted, onDecrypted);
  return () => client.off(MatrixEventEvent.Decrypted, onDecrypted);
}

/** Initial sync does not decrypt every timeline event; attempt each one before projection. */
export async function decryptTimelineEvents(client: Pick<MatrixClient, 'decryptEventIfNeeded'>,
  events: readonly MatrixEvent[]): Promise<void> {
  await Promise.all(events.map(async event => {
    if (event.getType() !== 'm.room.encrypted' || event.isDecryptionFailure()) return;
    // Missing historical keys are represented as unavailable entries. The SDK
    // retries them when keys arrive and emits MatrixEventEvent.Decrypted.
    try { await client.decryptEventIfNeeded(event); } catch { /* Keep the ciphertext entry. */ }
  }));
}

/** A live event can arrive while history is loading; only backward insertions belong to the page. */
export async function paginateHistoricalEvents(client: Pick<MatrixClient, 'on' | 'off' | 'paginateEventTimeline'>,
  timeline: EventTimeline, roomId: RoomId, limit: number): Promise<Readonly<{ events: readonly MatrixEvent[]; hasMore: boolean }>> {
  const historicalIds = new Set<string>();
  const record = (event: MatrixEvent, room: Room | undefined, toStartOfTimeline: boolean | undefined) => {
    const id = event.getId();
    if (room?.roomId === roomId && toStartOfTimeline && id) historicalIds.add(id);
  };
  client.on(RoomEvent.Timeline, record);
  try {
    const hasMore = await client.paginateEventTimeline(timeline, { backwards: true, limit });
    return { events: timeline.getEvents().filter(event => historicalIds.has(event.getId() ?? '')), hasMore };
  } finally {
    client.off(RoomEvent.Timeline, record);
  }
}

function startAndWaitForInitialSync(client: MatrixClient, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (done: () => void) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', abort);
      client.off(ClientEvent.Sync, synced);
      done();
    };
    const abort = () => finish(() => reject(new DOMException('aborted', 'AbortError')));
    const synced = (state: SyncState) => {
      if (state === SyncState.Prepared || state === SyncState.Syncing) finish(resolve);
      if (state === SyncState.Error || state === SyncState.Stopped) finish(() => reject(new Error('Matrix sync unavailable')));
    };
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    client.on(ClientEvent.Sync, synced);
    const filter = new Filter(client.getUserId());
    filter.setTimelineLimit(SYNC_TIMELINE_LIMIT);
    void Promise.resolve(client.startClient({ initialSyncLimit: 50, filter, lazyLoadMembers: true, disablePresence: false }))
      .catch(error => finish(() => reject(error)));
  });
}

export async function startMatrixClient(client: MatrixClient, signal: AbortSignal): Promise<void> {
  try {
    await startAndWaitForInitialSync(client, signal);
  } catch (error) {
    client.stopClient();
    throw error;
  }
}

export function createMatrixRoomRequest(input: Readonly<{ operationId: string; title: string | null }>) {
  return {
    visibility: Visibility.Private,
    preset: Preset.PrivateChat,
    ...(input.title ? { name: input.title } : {}),
    initial_state: [
      { type: EventType.RoomEncryption, state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
      { type: EventType.RoomHistoryVisibility, state_key: '', content: { history_visibility: 'shared' } },
      { type: CREATE_EVENT, state_key: '', content: { operation_id: input.operationId } },
    ],
  };
}

export async function waitForEncryptedRoom(client: MatrixClient, roomId: string, signal?: AbortSignal): Promise<Room> {
  const combined = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
  while (!combined.aborted) {
    const room = client.getRoom(roomId);
    if (room?.hasEncryptionStateEvent()) return room;
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(combined.reason);
      };
      const timer = setTimeout(() => {
        combined.removeEventListener('abort', abort);
        resolve();
      }, 25);
      combined.addEventListener('abort', abort, { once: true });
    });
  }
  throw combined.reason;
}

class MatrixRuntime {
  active: ActiveClient | null = null;

  constructor(private readonly device: () => DevicePort, private readonly participants: ParticipantResolver,
    private readonly publishSigningKeys: PublishSigningKeys) {}

  engineFactory(): DeviceEngineFactory {
    const device = this.device;
    const principals = this.principalByOwner;
    const participants = this.participants;
    const publishSigningKeys = this.publishSigningKeys;
    const setActive = (active: ActiveClient | null) => { this.active = active; };
    const activeClient = () => this.active;
    return {
      open: async (input: EngineOpenInput) => {
        const session = credentials(input.session.credentials);
        if (session === null) throw new Error('Matrix credentials unavailable');
        const accountKeys = accountKeyReplacement(publishSigningKeys);
        const liveSync = createLiveSync(accountKeys.fetch);
        const client = createClient({
          baseUrl: session.homeserverOrigin,
          userId: session.userId,
          accessToken: session.accessToken,
          deviceId: input.session.deviceId,
          localTimeoutMs: 30_000,
          fetchFn: liveSync.fetch,
        });
        const linkSignals = listenForLinkSignals(client);
        await client.initRustCrypto({ useIndexedDB: true, cryptoDatabasePrefix: input.store.name });
        const crypto = client.getCrypto();
        if (!crypto) throw new Error('Matrix crypto unavailable');
        let stopped = false;
        let crossSigningStarted = false;
        const crossSigningAbort = new AbortController();
        return {
          async identity() {
            const keys = await crypto.getOwnDeviceKeys();
            return { fingerprint: keys.ed25519, created: false };
          },
          async start(signal) {
            try {
              await startMatrixClient(client, signal);
            } catch (error) {
              stopped = true;
              throw error;
            }
            try {
              const generation = device().current().generation;
              const principal = principals.get(input.ownerId);
              if (!principal) throw new Error('identity generation replaced');
              const userId = client.getUserId();
              if (!userId) throw new Error('Matrix user identity unavailable');
              const mappings = await participants.resolve([userId], signal);
              const mapping = mappings?.get(userId);
              if (!mapping) throw new Error('Matrix participant mapping unavailable');
              setActive({
                client,
                principal,
                actor: { ...mapping, displayName: ownerFirstName(principal.verifiedEmail), deviceIds: [input.session.deviceId] },
                generation,
              });
              if (!crossSigningStarted) {
                crossSigningStarted = true;
                // Cross-signing is optional maintenance, after sync and activation.
                void ensureCrossSigning(crypto, session.userId,
                  AbortSignal.any([signal, crossSigningAbort.signal])).then(async result => {
                  if (crossSigningAbort.signal.aborted) return;
                  const { setUnsharedHistory } = await import('./history-share-notice');
                  if (crossSigningAbort.signal.aborted) return;
                  const stop = shareHistoryWithAddedAgents(client, crypto as CryptoApi & HistorySharer, Date.now, setUnsharedHistory);
                  crossSigningAbort.signal.addEventListener('abort', () => { stop(); setUnsharedHistory([]); }, { once: true });
                  const { showDeviceLink } = await import('./device-link');
                  const stopLink = showDeviceLink(await createDeviceLink({ client, crypto: crypto as CryptoApi & LinkCrypto, crossSigning: result,
                    signals: linkSignals, refresh: liveSync.refresh, replaceAccountKeys: () => accountKeys.replace(crypto, session.userId) }));
                  if (crossSigningAbort.signal.aborted) stopLink();
                  else crossSigningAbort.signal.addEventListener('abort', stopLink, { once: true });
                }).catch(() => undefined);
              }
            } catch (error) {
              stopped = true;
              client.stopClient();
              throw error;
            }
          },
          async close() {
            crossSigningAbort.abort();
            linkSignals.stop();
            liveSync.stop();
            if (activeClient()?.client === client) setActive(null);
            // stopClient also closes the crypto store that initRustCrypto opened, so a
            // generation ended before start does not keep its IndexedDB connection.
            if (!stopped) {
              stopped = true;
              client.stopClient();
            }
          },
        };
      },
    };
  }

  readonly principalByOwner = new Map<OwnerId, AuthPrincipal>();
}

/** Project a Matrix event without mistaking pending ciphertext for an empty room. */
export function projectMatrixTimelineEvent(event: MatrixEvent, participant: ParticipantView,
  authorDeviceId: DeviceId | null, limits: ContentLimits): SubstrateEvent | null {
  const eventId = event.getId();
  const sender = event.getSender();
  if (!eventId || !sender) return null;
  const receivedAt = new Date(event.getTs()).toISOString();
  if (event.isDecryptionFailure()) {
    return {
      kind: 'undecryptable', eventId: eventId as EventId,
      authorParticipantId: participant.participantId,
      reason: event.decryptionFailureReason === 'MEGOLM_UNKNOWN_INBOUND_SESSION_ID' ? 'missing_key' : 'decryption_failed',
      receivedAt,
    };
  }
  if (event.getType() === 'm.room.encrypted') {
    return { kind: 'undecryptable', eventId: eventId as EventId,
      authorParticipantId: participant.participantId, reason: 'decryption_failed', receivedAt };
  }
  const transactionId = event.getUnsigned().transaction_id;
  return projectWireEvent({ type: event.getType(), content: event.getContent(), eventId: eventId as EventId, participant, authorDeviceId,
    clientTxnId: typeof transactionId === 'string' ? transactionId : null, receivedAt,
    ...(event.getType() === 'm.room.member' ? { previousContent: event.getPrevContent() } : {}) }, limits);
}

/**
 * The sending device of a decrypted message that is no longer in its sender's
 * device list. Devices rotate: a removed agent's device is logged out when it
 * rejoins, but its earlier messages stay. The SDK still authenticated the
 * Megolm session; only a proven sender mismatch is refused.
 */
export async function rotatedDeviceId(crypto: Pick<CryptoApi, 'getEncryptionInfoForEvent'>, event: MatrixEvent): Promise<DeviceId | undefined> {
  const info = await crypto.getEncryptionInfoForEvent(event).catch(() => null);
  if (info === null || info.shieldReason === EventShieldReason.MISMATCHED_SENDER) return undefined;
  const decoded = decodeDeviceId(event.getWireContent().device_id);
  return decoded.ok ? decoded.value : undefined;
}

export async function sendRoomMessage(
  client: Pick<MatrixClient, 'getRoom' | 'sendEvent' | 'resendEvent' | 'getDeviceId'>,
  input: { roomId: RoomId; clientTxnId: string; content: MessageContent },
): Promise<SubstrateEffect<{ eventId: EventId; authorDeviceId: DeviceId }>> {
  try {
    const room = client.getRoom(input.roomId);
    if (!room?.hasEncryptionStateEvent()) return { kind: 'unavailable' };
    const payload = encodeMessageContent(input.content);
    // The SDK refuses a second `sendEvent` with a transaction ID it knows, so a retry resends its failed event.
    const failed = room.getEventForTxnId(input.clientTxnId);
    const response = failed?.status === EventStatus.NOT_SENT ? await client.resendEvent(failed, room) : await client.sendEvent(input.roomId, EventType.RoomMessage,
      payload as unknown as { msgtype: MsgType.Text | MsgType.Notice; body: string }, input.clientTxnId);
    return {
      kind: 'done',
      value: { eventId: response.event_id as EventId, authorDeviceId: client.getDeviceId() as DeviceId },
    };
  } catch (error) {
    return effectFailure(error);
  }
}

/**
 * How long a projection reuses a participant lookup. Every timeline event
 * re-projects the whole live timeline, so uncached lookups made each history
 * page cost one control request per event; known senders now cost none.
 */
const PARTICIPANT_LOOKUP_TTL_MS = 60_000;
const LOOKUP_FAILED = Symbol('lookup failed');

export class MatrixSubstrate implements RoomSubstrate {
  // ponytail: entries for ended sessions are never evicted; fine while a tab sees a handful of rooms and sessions.
  private readonly lookups = new Map<string, Readonly<{ at: number; value: Promise<unknown> }>>();

  constructor(
    private readonly runtime: MatrixRuntime,
    private readonly limits: ContentLimits,
    private readonly participants: ParticipantResolver,
  ) {}

  /**
   * Resolves each key at most once per TTL; concurrent callers share the request. A key the answer
   * leaves out is kept as `undefined`. A failed request (null or thrown) is not kept and fails every key it covered.
   */
  private cachedLookups<T>(keys: readonly string[], load: (missing: readonly string[]) => Promise<ReadonlyMap<string, T> | null>):
    Promise<(T | undefined)[] | null> {
    const now = Date.now();
    const missing = keys.filter(key => { const hit = this.lookups.get(key); return !hit || now - hit.at >= PARTICIPANT_LOOKUP_TTL_MS; });
    if (missing.length > 0) {
      const request = load(missing);
      for (const key of missing) {
        const value = request.then(found => found === null ? LOOKUP_FAILED : found.get(key));
        this.lookups.set(key, { at: now, value });
        const forget = () => { if (this.lookups.get(key)?.value === value) this.lookups.delete(key); };
        value.then(found => { if (found === LOOKUP_FAILED) forget(); }, forget);
      }
    }
    return Promise.all(keys.map(key => this.lookups.get(key)!.value as Promise<T | undefined | typeof LOOKUP_FAILED>))
      .then(values => values.includes(LOOKUP_FAILED) ? null : values as (T | undefined)[]);
  }

  private active(): ActiveClient {
    if (this.runtime.active === null) throw new Error('Matrix client unavailable');
    return this.runtime.active;
  }

  async createRoom(input: Readonly<{ operationId: string; title: string | null }>, options?: { signal?: AbortSignal }): Promise<SubstrateEffect<RoomSummary>> {
    try {
      const { client } = this.active();
      const created = await client.createRoom(createMatrixRoomRequest(input));
      await waitForEncryptedRoom(client, created.room_id, options?.signal);
      return {
        kind: 'done',
        value: {
          roomId: created.room_id as RoomId,
          title: input.title,
          membership: 'joined',
          revision: `matrix:${created.room_id}`,
        },
      };
    } catch (error) {
      return effectFailure(error);
    }
  }

  async findCreatedRoom(input: Readonly<{ operationId: string }>): Promise<CreateLookup> {
    try {
      for (const room of this.active().client.getRooms()) {
        const marker = room.currentState.getStateEvents(CREATE_EVENT, '');
        if (marker?.getContent().operation_id === input.operationId) return { kind: 'found', room: roomSummary(room, this.limits) };
      }
      // A local sync not containing the marker is not proof that a timed-out
      // create did not land. Keep the operation indeterminate until a later
      // sync observes its marker instead of risking a duplicate room.
      return { kind: 'unknown' };
    } catch {
      return { kind: 'unavailable' };
    }
  }

  async room(roomId: RoomId, options?: { signal?: AbortSignal }): Promise<SubstrateRead<RoomSummary>> {
    try {
      const active = this.active();
      const room = await waitForEncryptedRoom(active.client, roomId, options?.signal);
      if (this.runtime.active !== active) return { kind: 'unavailable' };
      return { kind: 'done', value: roomSummary(room, this.limits) };
    } catch { return { kind: 'unavailable' }; }
  }

  async sendEvent(input: Readonly<{ roomId: RoomId; clientTxnId: string; content: MessageContent }>): Promise<SubstrateEffect<{ eventId: EventId; authorDeviceId: DeviceId }>> {
    try {
      return sendRoomMessage(this.active().client, input);
    } catch (error) {
      return effectFailure(error);
    }
  }

  private async events(events: readonly MatrixEvent[], roomId: RoomId): Promise<readonly SubstrateEvent[]> {
    const active = this.active();
    await decryptTimelineEvents(active.client, events);
    if (this.runtime.active !== active) throw new Error('Matrix session changed during timeline decryption');
    const joinTs = ownJoinTs(active.client.getRoom(roomId), active.client.getUserId());
    // The SDK's local copy of a message being sent (`~` ID) is skipped: the timeline
    // already shows its own pending row, and the copy cannot be matched to it.
    const visibleEvents = events.filter(event => !event.getId()?.startsWith('~') && !isPreJoinUndecryptable(event, joinTs));
    const senders = [...new Set(visibleEvents.flatMap(event => event.getSender() ? [event.getSender()!] : []))];
    const session = participantSession(active);
    if (!session) {
      historyDiagnostic('history_participants');
      throw new Error('Matrix participant session unavailable');
    }
    const scope = `${active.generation}\n${roomId}\nsender\n`;
    const mappings = await this.cachedLookups(senders.map(sender => scope + sender), async keys => {
      const found = await this.participants.resolve(keys.map(key => key.slice(scope.length)), undefined, roomId, undefined, session);
      return found && new Map([...found].map(([sender, view]) => [scope + sender, view]));
      // A sender control leaves out is skipped below, as before; only a failed request fails the page.
    }).then(views => views && new Map(senders.flatMap((sender, index) => views[index] ? [[sender, views[index]] as const] : []))).catch(error => {
      historyDiagnostic('history_participants');
      throw error;
    });
    if (this.runtime.active !== active) {
      historyDiagnostic('history_participants');
      throw new Error('Matrix session changed during participant resolution');
    }
    const crypto = active.client.getCrypto();
    if (mappings === null) {
      historyDiagnostic('history_participants');
      throw new Error('Matrix participant attribution unavailable');
    }
    if (crypto === undefined) {
      historyDiagnostic('history_device_info');
      throw new Error('Matrix crypto unavailable');
    }
    const devices = await crypto.getUserDeviceInfo(senders, true).catch(error => {
      historyDiagnostic('history_device_info');
      throw error;
    });
    if (this.runtime.active !== active) {
      historyDiagnostic('history_device_info');
      throw new Error('Matrix session changed during device attribution');
    }
    const projectedEvents: SubstrateEvent[] = [];
    for (const event of visibleEvents) {
      const sender = event.getSender();
      const mapping = sender ? mappings.get(sender) : undefined;
      if (!sender || !mapping) continue;
      const claimed = event.getClaimedEd25519Key();
      const device = claimed
        ? [...(devices.get(sender)?.values() ?? [])].find(candidate => candidate.getFingerprint() === claimed)
        : undefined;
      const unattributed = !event.isDecryptionFailure() && event.getType() === EventType.RoomMessage && device === undefined;
      const deviceId = unattributed ? await rotatedDeviceId(crypto, event) : device?.deviceId as DeviceId | undefined;
      const participant: ParticipantView = {
        ...mapping,
        displayName: sender === active.client.getUserId() ? ownerFirstName(active.principal.verifiedEmail)
          : mapping.displayName === sender ? departedName(active.client, roomId, sender, mapping.kind) : mapping.displayName,
        deviceIds: deviceId ? [deviceId] : [],
      };
      // One message that cannot be tied to its sender is a placeholder, never a failed page.
      const projected = unattributed && deviceId === undefined
        ? { kind: 'undecryptable' as const, eventId: event.getId() as EventId, authorParticipantId: participant.participantId,
          reason: 'decryption_failed' as const, receivedAt: new Date(event.getTs()).toISOString() }
        : projectMatrixTimelineEvent(event, participant, deviceId ?? null, this.limits);
      if (projected) projectedEvents.push(projected);
    }
    return attachNameTargets(projectedEvents,
      targetId => {
        const key = `${active.generation}\n${roomId}\ntarget\n${targetId}`;
        // The whole answer is kept, so a lookup that omits the target still rejects that claim, not the page.
        return this.cachedLookups([key], async () => {
          const found = await this.participants.resolve([], undefined, roomId, [targetId], session);
          return found && new Map([[key, found]]);
        }).then(found => found?.[0] ?? null);
      },
      () => this.runtime.active === active).catch(error => {
      historyDiagnostic('history_participants');
      throw error;
    });
  }

  async timeline(input: Readonly<{ roomId: RoomId; cursor: string | null; limit: number }>): Promise<SubstrateRead<{ events: readonly SubstrateEvent[]; nextCursor: string | null; revision: string }>> {
    try {
      const active = this.active();
      const room = await waitForEncryptedRoom(active.client, input.roomId);
      const timeline = room.getLiveTimeline();
      const currentCursor = timeline.getPaginationToken(Direction.Backward);
      let source: readonly MatrixEvent[];
      let hasMore = currentCursor !== null;
      if (input.cursor === null) {
        const all = timeline.getEvents();
        source = all.slice(Math.max(0, all.length - input.limit));
      } else {
        if (input.cursor !== currentCursor) return { kind: 'rejected', code: 'invalid_request' };
        const page = await paginateHistoricalEvents(active.client, timeline, input.roomId, input.limit);
        hasMore = page.hasMore;
        source = page.events;
      }
      if (this.runtime.active !== active) throw new Error('Matrix session changed during timeline pagination');
      const page = await this.events(source, input.roomId);
      if (this.runtime.active !== active) throw new Error('Matrix session changed during timeline projection');
      return {
        kind: 'done',
        value: {
          events: page,
          nextCursor: hasMore ? timeline.getPaginationToken(Direction.Backward) : null,
          revision: room.getLastLiveEvent()?.getId() ?? `matrix:${input.roomId}:empty`,
        },
      };
    } catch (error) {
      return readFailure(error);
    }
  }

  subscribe(roomId: RoomId, listener: (update: SubstrateUpdate) => void): () => void {
    let disposed = false;
    const active = this.runtime.active;
    if (!active) return () => undefined;
    const abort = new AbortController();
    let publishEpoch = 0;
    let held = false;
    const publish = (): Promise<void> | undefined => {
      if (disposed || this.runtime.active !== active) return;
      held = isCatchingUp(active.client);
      if (held) return;
      const room = active.client.getRoom(roomId);
      if (!room) return;
      const epoch = ++publishEpoch;
      const summary = roomSummary(room, this.limits);
      // Removal must reach the UI even when control no longer resolves this
      // room's participants, so it cannot depend on timeline attribution.
      if (summary.membership === 'left' || summary.membership === 'revoked') {
        listener({ generation: active.generation, room: summary, events: [] });
        return;
      }
      const source = [...room.getLiveTimeline().getEvents()];
      return this.events(source, roomId).then(events => {
        const ignoredEventIds = source.flatMap(event => {
          const id = event.getId();
          return id && event.getType() === CHANNEL_EVENT_TYPE && !event.isDecryptionFailure() && !decodeChannelEvent(event.getContent()).ok
            ? [id as EventId] : [];
        });
        if (!disposed && this.runtime.active === active && epoch === publishEpoch) {
          listener({ generation: active.generation, room: roomSummary(room, this.limits), events, ignoredEventIds });
        }
      }).catch(() => undefined);
    };
    // A history page arrives as one Timeline event per row, then one Decrypted
    // event per row across later tasks. Each publish re-projects the whole live
    // timeline, so run one at a time and fold everything that arrives meanwhile
    // into a single follow-up.
    let publishing: Promise<void> | null = null;
    let republish = false;
    const schedulePublish = () => {
      if (publishing) { republish = true; return; }
      publishing = Promise.resolve().then(publish).finally(() => {
        publishing = null;
        if (republish) { republish = false; schedulePublish(); }
      });
    };
    const receive = (_event: MatrixEvent, eventRoom: Room | undefined) => {
      if (eventRoom?.roomId === roomId) schedulePublish();
    };
    active.client.on(RoomEvent.Timeline, receive);
    const disposeDecryption = subscribeRoomDecryption(active.client, roomId,
      () => !disposed && this.runtime.active === active, schedulePublish);
    const membershipChanged = () => schedulePublish();
    active.client.on(RoomEvent.MyMembership, membershipChanged);
    // The whole backlog renders in one update once catch-up ends.
    const synced = () => { if (held) schedulePublish(); };
    active.client.on(ClientEvent.Sync, synced);
    void waitForEncryptedRoom(active.client, roomId, abort.signal).then(publish).catch(() => undefined);
    return () => {
      disposed = true;
      abort.abort();
      active.client.off(ClientEvent.Sync, synced);
      active.client.off(RoomEvent.MyMembership, membershipChanged);
      active.client.off(RoomEvent.Timeline, receive);
      disposeDecryption();
    };
  }
}

/** The listening mode `userId` reports in its `m.room.member` content. */
export function readListeningMode(client: Pick<MatrixClient, 'getRoom'>, roomId: string, userId: string): ListeningMode {
  return memberListeningMode(client.getRoom(roomId)?.currentState.getStateEvents(EventType.RoomMember, userId)?.getContent());
}

/** Whether the viewer locked agent `userId`'s mode in `roomId`, from their private room account data. */
export function readModeLocked(client: Pick<MatrixClient, 'getRoom'>, roomId: string, userId: string): boolean {
  return client.getRoom(roomId)?.getAccountData(MODE_LOCKS_ACCOUNT_DATA_TYPE)?.getContent()[userId] === true;
}

/** The listener timeout the viewer set for agent `userId` in `roomId`, from their private room account data; Off by default. */
export function readIdleMute(client: Pick<MatrixClient, 'getRoom'>, roomId: string, userId: string): IdleMuteMinutes {
  const saved = client.getRoom(roomId)?.getAccountData(IDLE_MUTE_ACCOUNT_DATA_TYPE)?.getContent()[userId];
  return IDLE_MUTE_CHOICES.find(choice => choice === saved) ?? DEFAULT_IDLE_MUTE_MIN;
}

type OwnMemberClient = Pick<MatrixClient, 'getRoom' | 'getUserId' | 'getStateEvent' | 'sendStateEvent'>;
const ownMemberWrites = new Map<string, Promise<unknown>>();

/**
 * The one writer of the viewer's own `m.room.member` content (name, colours, archive).
 * Writes run one at a time per room, and each reads the server's latest content
 * first, so back-to-back edits merge instead of overwriting each other. `change`
 * gets the current content and returns the keys to set, or null to send nothing.
 */
export function updateOwnMember(client: OwnMemberClient, roomId: string,
  change: (content: Record<string, unknown>) => Record<string, unknown> | null): Promise<'sent' | 'failed'> {
  const userId = client.getUserId();
  if (!userId) return Promise.resolve('failed');
  const key = `${userId}\n${roomId}`;
  const write = async (): Promise<'sent' | 'failed'> => {
    try {
      const latest = await client.getStateEvent(roomId, EventType.RoomMember, userId);
      if (latest.membership !== 'join') return 'failed';
      const next = change(latest);
      if (!next) return 'failed';
      const send = client.sendStateEvent as unknown as (roomId: string, type: string, content: object, stateKey: string) => Promise<unknown>;
      await send.call(client, roomId, EventType.RoomMember, { ...next, membership: 'join' }, userId);
      return 'sent';
    } catch { return 'failed'; }
  };
  const result = (ownMemberWrites.get(key) ?? Promise.resolve()).then(write);
  ownMemberWrites.set(key, result);
  return result;
}

/**
 * Sets the viewer's own name in one channel: their room-scoped `m.room.member`
 * displayname, which every client already reads as the member's name there. The
 * homeserver accepts a member event only from that member, so no one else can set it.
 */
export async function setOwnChannelName(client: OwnMemberClient, roomId: string, name: string): Promise<ChannelNameResult> {
  const checked = checkName(name, 'username');
  if (!checked.ok) return { kind: 'error', code: 'invalid_name', reason: checked.error };
  const userId = client.getUserId();
  const room = client.getRoom(roomId);
  if (!userId || !room) return { kind: 'error', code: 'unavailable' };
  const wanted = checked.name.toLowerCase();
  if (room.getJoinedMembers().some(member => member.userId !== userId && member.rawDisplayName.toLowerCase() === wanted)) {
    return { kind: 'error', code: 'name_taken' };
  }
  return await updateOwnMember(client, roomId, content => ({ ...content, displayname: checked.name })) === 'sent'
    ? { kind: 'ok', name: checked.name } : { kind: 'error', code: 'unavailable' };
}

type ChannelTitleClient = Pick<MatrixClient, 'getUserId' | 'getRoom' | 'setRoomName'>;

/** Whether the viewer, joined, holds the power level the room requires to send `m.room.name`. */
export function canRenameChannel(client: Pick<MatrixClient, 'getUserId' | 'getRoom'>, roomId: string): boolean {
  const userId = client.getUserId();
  const room = client.getRoom(roomId);
  return !!userId && room?.getMyMembership() === 'join' && room.currentState.maySendStateEvent(EventType.RoomName, userId);
}

/**
 * Renames the channel: a new `m.room.name`, plaintext room state exactly as channel
 * creation sends it, checked against the same title rules. The homeserver enforces
 * the power level; the local check only spares a doomed request.
 */
export async function renameChannel(client: ChannelTitleClient, roomId: string, title: string,
  limits: Pick<ContentLimits, 'maxRoomTitleBytes'>): Promise<ChannelTitleResult> {
  const trimmed = title.trim();
  const invalid = trimmed === '' ? 'title_invalid' : validateTitle(trimmed, limits);
  if (invalid) return { kind: 'error', code: invalid };
  if (!canRenameChannel(client, roomId)) return { kind: 'error', code: 'forbidden' };
  try {
    await client.setRoomName(roomId, trimmed);
    return { kind: 'ok', title: trimmed };
  } catch (error) {
    return { kind: 'error', code: matrixFailure(error) === 'forbidden' ? 'forbidden' : 'unavailable' };
  }
}

/** A member's colours in `roomId` (#1308), from their own member event. */
export function readChannelColors(client: Pick<MatrixClient, 'getRoom'>, roomId: string, userId: string): ChannelColors | null {
  return memberChannelColors(client.getRoom(roomId)?.currentState.getStateEvents(EventType.RoomMember, userId)?.getContent());
}

/**
 * Sets the viewer's own colours in one channel, in their member event, keeping
 * its other content. Only the member can send it; others' clients honour agent
 * entries only for agents this member owns.
 */
export function setOwnChannelColors(client: OwnMemberClient, roomId: string, colors: ChannelColors): Promise<'sent' | 'failed'> {
  const checked = memberChannelColors({ [CHANNEL_COLORS_MEMBER_KEY]: colors });
  if (!checked) return Promise.resolve('failed');
  return updateOwnMember(client, roomId, content => ({ ...content, [CHANNEL_COLORS_MEMBER_KEY]: checked }));
}

/** Whether the viewer archived the room: their private room account data, or a legacy member flag not yet migrated. */
export function viewerArchived(room: Pick<Room, 'getAccountData' | 'getMember'>, viewer: string): boolean {
  return room.getAccountData(ARCHIVED_ACCOUNT_DATA_TYPE)?.getContent().archived === true
    || memberArchived(room.getMember(viewer)?.events.member?.getContent());
}

/**
 * Archives or unarchives the channel for the viewer only, in their private room account data, and tells each of
 * their own agents in the room (`agents`, resolved by the control server) by to-device notice. Strips the legacy public member flag (#1327) if present.
 */
export async function setOwnArchived(client: OwnMemberClient & Pick<MatrixClient, 'setRoomAccountData' | 'sendToDevice'>,
  roomId: string, archived: boolean, agents: readonly string[]): Promise<'sent' | 'failed'> {
  try {
    const userId = client.getUserId();
    const room = client.getRoom(roomId);
    const own = userId ? room?.currentState.getStateEvents(EventType.RoomMember, userId) : null;
    if (!userId || !room || !own || own.getContent().membership !== 'join') return 'failed';
    const setData = client.setRoomAccountData as unknown as (roomId: string, type: string, content: object) => Promise<unknown>;
    await setData.call(client, roomId, ARCHIVED_ACCOUNT_DATA_TYPE, archived ? { archived: true } : {});
    const notice: ArchiveNotice = { v: 1, room_id: roomId, archived };
    if (agents.length) await client.sendToDevice(ARCHIVE_NOTICE_TYPE, new Map(agents.map(agent => [agent, new Map([['*', notice]])])));
    if (!memberArchived(own.getContent())) return 'sent';
    return await updateOwnMember(client, roomId, content => {
      const rest = { ...content };
      delete rest[ARCHIVED_MEMBER_KEY];
      return rest;
    });
  } catch { return 'failed'; }
}

/** Moves each legacy public member-event archive flag into private account data, once per room per load. */
export function migrateLegacyArchives(client: Parameters<typeof setOwnArchived>[0] & Pick<MatrixClient, 'getRooms'>, started: Set<string>,
  agentsOf: (roomId: string) => Promise<readonly string[] | null>): void {
  const userId = client.getUserId();
  for (const room of client.getRooms()) {
    if (!userId || started.has(room.roomId) || !memberArchived(room.getMember(userId)?.events.member?.getContent())) continue;
    started.add(room.roomId);
    void agentsOf(room.roomId).then(agents => agents && setOwnArchived(client, room.roomId, true, agents));
  }
}

/**
 * A departed sender's last name in `roomId`. The control server names only joined members and returns the raw
 * user id for anyone removed or gone, so this reads their latest member event (a leave keeps the old name in its
 * prev_content), else a fixed label: never the raw Matrix id.
 */
export function departedName(client: Pick<MatrixClient, 'getRoom'>, roomId: string, userId: string, kind: 'human' | 'agent'): string {
  const event = client.getRoom(roomId)?.currentState.getStateEvents(EventType.RoomMember, userId);
  const name: unknown = event?.getContent().displayname ?? event?.getPrevContent().displayname;
  // The same bounds the control server applies to a joined member's name.
  return typeof name === 'string' && name.trim() !== '' && name.length <= 256 && name !== userId && !/[\u0000-\u001f\u007f-\u009f]/u.test(name) ? name : kind === 'agent' ? 'Removed agent' : 'Former member';
}

/** When `userId` took its current name in `roomId`: the time of its latest membership event. */
export function memberSince(client: Pick<MatrixClient, 'getRoom'>, roomId: string, userId: string): number | null {
  return client.getRoom(roomId)?.currentState.getStateEvents(EventType.RoomMember, userId)?.getTs() ?? null;
}

/**
 * Matrix presence as the roster shows it; `null` until the server has sent any. Idle (`unavailable`)
 * still counts as connected, unless it carries a reason: an agent away on a usage limit. `offline`
 * never carries one, because Synapse keeps a hard-killed agent's last reason after its sync times out.
 */
export function memberPresence(client: Pick<MatrixClient, 'getUser'>, userId: string): MemberPresence | null {
  const user = client.getUser(userId);
  const event = user?.events.presence;
  if (!user || !event) return null;
  const reason = event.getContent().status_msg;
  const away = user.presence === 'unavailable' && typeof reason === 'string' && reason !== '';
  if (user.presence !== 'offline' && !away) return { connection: 'connected' };
  return { connection: 'offline', since: user.lastPresenceTs - (user.lastActiveAgo ?? 0), ...(away ? { reason: reason.slice(0, 80) } : {}) };
}

/** Whether `userId`'s read receipt (or a later message of theirs) covers a loaded event. */
export function hasReadEvent(client: Pick<MatrixClient, 'getRoom'>, roomId: string, userId: string, eventId: string): boolean {
  const room = client.getRoom(roomId);
  return !!room?.findEventById(eventId) && room.hasUserReadEvent(userId, eventId);
}

/** Calls `onNames` with the other members typing in `roomId` (Matrix `m.typing`), now and on each change, renames included. */
export function subscribeTyping(client: Pick<MatrixClient, 'getRoom' | 'getUserId' | 'on' | 'off'>, roomId: string,
  onNames: (names: readonly string[]) => void): () => void {
  const emit = () => onNames(client.getRoom(roomId)?.getMembers()
    .filter(member => member.typing && member.userId !== client.getUserId()).map(member => member.name) ?? []);
  const changed = (_event: unknown, member: { roomId: string }) => { if (member.roomId === roomId) emit(); };
  client.on(RoomMemberEvent.Typing, changed);
  client.on(RoomMemberEvent.Name, changed);
  emit();
  return () => { client.off(RoomMemberEvent.Typing, changed); client.off(RoomMemberEvent.Name, changed); };
}

const TYPING_TIMEOUT_MS = 30_000;
const TYPING_REFRESH_MS = 20_000;
/** Sends `m.typing` true at most every 20 s while typing, and false only after a true. `sent` holds when each room last said true. */
export function sendTyping(client: Pick<MatrixClient, 'sendTyping'>, sent: Map<string, number>, roomId: string, typing: boolean, now = Date.now()): void {
  const last = sent.get(roomId);
  if (typing ? last !== undefined && now - last < TYPING_REFRESH_MS : last === undefined) return;
  if (typing) sent.set(roomId, now); else sent.delete(roomId);
  void client.sendTyping(roomId, typing, TYPING_TIMEOUT_MS).catch(() => undefined);
}

/** Sends the owner's encrypted listening-mode command to one agent. A `locked` or `idleMuteMin` change is first saved in the owner's account data. */
export async function sendListeningMode(client: Pick<MatrixClient, 'getRoom' | 'sendEvent' | 'setRoomAccountData'>, roomId: string, userId: string,
  mode: ListeningMode, txnId: string, locked?: boolean, idleMuteMin?: IdleMuteMinutes): Promise<'sent' | 'failed'> {
  try {
    const room = client.getRoom(roomId);
    if (!room?.hasEncryptionStateEvent() || !/^@[^:\s]+:\S+$/.test(userId)) return 'failed';
    const setData = client.setRoomAccountData as unknown as (roomId: string, type: string, content: object) => Promise<unknown>;
    if (locked !== undefined) {
      const locks: Record<string, unknown> = { ...room.getAccountData(MODE_LOCKS_ACCOUNT_DATA_TYPE)?.getContent() };
      if (locked) locks[userId] = true; else delete locks[userId];
      await setData.call(client, roomId, MODE_LOCKS_ACCOUNT_DATA_TYPE, locks);
    }
    if (idleMuteMin !== undefined) {
      const timeouts: Record<string, unknown> = { ...room.getAccountData(IDLE_MUTE_ACCOUNT_DATA_TYPE)?.getContent() };
      if (idleMuteMin === DEFAULT_IDLE_MUTE_MIN) delete timeouts[userId]; else timeouts[userId] = idleMuteMin;
      await setData.call(client, roomId, IDLE_MUTE_ACCOUNT_DATA_TYPE, timeouts);
    }
    const send = client.sendEvent as unknown as (roomId: string, type: string, content: object, txnId: string) => Promise<unknown>;
    const content: ListeningModeCommandContent = { v: 1, agent: userId, mode, ...(locked !== undefined ? { locked } : {}), ...(idleMuteMin !== undefined ? { idleMuteMin } : {}) };
    await send.call(client, roomId, LISTENING_MODE_COMMAND_TYPE, content, txnId);
    return 'sent';
  } catch { return 'failed'; }
}

export type MatrixBrowserPorts = Readonly<{
  device: DevicePort;
  room: RoomPort & Pick<ChannelService, 'observeEntries'>;
  conversations: ConversationIndexPort;
  syncStatus: SyncStatusPort;
  /** Current SDK membership, independent of timeline attribution readiness. */
  isJoined(roomId: RoomId): boolean;
  listeningMode(roomId: RoomId, userId: string): ListeningMode;
  modeLocked(roomId: RoomId, userId: string): boolean;
  idleMute(roomId: RoomId, userId: string): IdleMuteMinutes;
  /** Calls `listener` whenever a member event or the viewer's mode locks or listener timeouts change in `roomId`. */
  subscribeListeningModes(roomId: RoomId, listener: () => void): () => void;
  subscribeMembership(roomId: RoomId, listener: () => void): () => void;
  setListeningMode(roomId: RoomId, userId: string, mode: ListeningMode, txnId: string, locked?: boolean, idleMuteMin?: IdleMuteMinutes): Promise<'sent' | 'failed'>;
  decideApproval(roomId: RoomId, request: string, decision: 'approved' | 'denied', txnId: string): Promise<'sent' | 'failed'>;
  participant(): ParticipantView | null;
  channelNames: ChannelNamesPort;
  channelTitles: ChannelTitlePort;
  memberSince(roomId: RoomId, userId: string): number | null;
  channelColors(roomId: RoomId, userId: string): ChannelColors | null;
  setChannelColors(roomId: RoomId, colors: ChannelColors): Promise<'sent' | 'failed'>;
  setArchived(roomId: RoomId, archived: boolean): Promise<'sent' | 'failed'>;
  presence(userId: string): MemberPresence | null;
  hasRead(roomId: RoomId, userId: string, eventId: string): boolean;
  typing: TypingPort;
  media: MediaPort;
  roomParticipants(roomId: RoomId, signal?: AbortSignal): Promise<readonly ParticipantView[] | null>;
}>;

/** Binds the selected Matrix SDK to KHA-111/112 without exposing it to UI controllers. */
export function createMatrixBrowserPorts(input: Readonly<{
  identity: IdentityPort;
  credentials: CredentialSource;
  limits: ContentLimits;
  participants: ParticipantResolver;
  publishSigningKeys: PublishSigningKeys;
}>): MatrixBrowserPorts {
  const runtime = new MatrixRuntime(() => device, input.participants, input.publishSigningKeys);
  const typingSent = new Map<string, number>();
  const archiveMigrations = new Set<string>();
  const index = createSharedConversationIndex<ActiveClient>(active => {
    migrateLegacyArchives(active.client, archiveMigrations, roomId => ownAgents(active, roomId));
    return projectJoinedEncryptedRooms(active.client, input.limits);
  }, (active, generation, publish) => subscribeConversationIndex(active.client,
    () => runtime.active === active && device.current().generation === generation, publish));
  /** The viewer's own agents joined to `roomId`, by the control server's mapping; null when it is unavailable. */
  const ownAgents = async (active: ActiveClient, roomId: string): Promise<readonly string[] | null> => {
    const session = participantSession(active);
    if (!session) return null;
    try {
      const userIds = Object.keys((await active.client.getJoinedRoomMembers(roomId)).joined);
      const mapping = await input.participants.resolve(userIds, undefined, roomId as RoomId, undefined, session);
      return mapping && userIds.filter(userId => mapping.get(userId)?.kind === 'agent' && mapping.get(userId)?.ownerId === active.principal.ownerId);
    } catch { return null; }
  };
  const credentialSource: CredentialSource = {
    async resolve(principal, signal) {
      runtime.principalByOwner.set(principal.ownerId, principal);
      return input.credentials.resolve(principal, signal);
    },
  };
  const browserDevice = createBrowserDeviceService({
    identity: input.identity,
    credentials: credentialSource,
    stores: createIndexedDbStoreFactory(),
    markers: createIndexedDbMarkerStore(),
    locks: createWebLockProvider(),
    engines: runtime.engineFactory(),
  });
  const substrate = new MatrixSubstrate(runtime, input.limits, input.participants);
  const journals = new Map<OwnerId, RoomJournal>();
  let current: { ownerId: OwnerId; generation: number; service: ReturnType<typeof createRoomService> } | null = null;
  const device: DevicePort = {
    ...browserDevice,
    async stop() {
      await browserDevice.stop();
      current?.service.stop();
      current = null;
      journals.clear();
      runtime.principalByOwner.clear();
    },
  };

  function service(): ReturnType<typeof createRoomService> | null {
    const active = runtime.active;
    const view = device.current();
    if (!active || view.state !== 'ready' || view.deviceId === null || active.generation !== view.generation) return null;
    if (current?.ownerId === active.principal.ownerId && current.generation === view.generation) return current.service;
    current?.service.stop();
    const next = createRoomService({
      principal: active.principal,
      actor: active.actor,
      device,
      substrate,
      journal: journals.get(active.principal.ownerId) ?? (() => {
        const journal = createBrowserRoomJournal(active.principal.ownerId);
        journals.set(active.principal.ownerId, journal);
        return journal;
      })(),
      limits: input.limits,
    });
    current = { ownerId: active.principal.ownerId, generation: view.generation, service: next };
    return next;
  }

  const room: RoomPort & Pick<ChannelService, 'observeEntries'> = {
    create: (value, options) => service()?.create(value, options) ?? Promise.resolve(unavailable()),
    prepareIntro: (value, options) => service()?.prepareIntro(value, options) ?? Promise.resolve(unavailable()),
    resumeIntro: (value, options) => service()?.resumeIntro(value, options) ?? Promise.resolve(unavailable()),
    send: (value, options) => service()?.send(value, options) ?? Promise.resolve(unavailable()),
    timeline: (value, options) => service()?.timeline(value, options) ?? Promise.resolve(unavailable()),
    observe(roomId, listener) {
      return service()?.observe(roomId, listener) ?? (() => undefined);
    },
    observeEntries(roomId, listener) {
      return service()?.observeEntries(roomId, listener) ?? (() => undefined);
    },
  };

  const conversations: ConversationIndexPort = {
    async markRead(ownerId, generation, roomId, eventId) {
      const active = runtime.active;
      const view = device.current();
      if (!active || active.principal.ownerId !== ownerId || view.state !== 'ready'
        || view.generation !== generation || active.generation !== generation) throw new Error('Read session unavailable');
      await markMatrixRoomRead(active.client, roomId, eventId);
    },
    snapshot(ownerId, generation) {
      const active = runtime.active;
      const view = device.current();
      if (!active || active.principal.ownerId !== ownerId || view.state !== 'ready' || view.generation !== generation || active.generation !== generation) return null;
      try { return index.snapshot(active); } catch { return null; }
    },
    subscribe(ownerId, generation, listener) {
      const active = runtime.active;
      if (!active || active.principal.ownerId !== ownerId || active.generation !== generation) return () => undefined;
      return index.subscribe(active, generation, listener);
    },
  };

  const syncStatus: SyncStatusPort = {
    live(ownerId, generation) {
      const active = runtime.active;
      const view = device.current();
      if (!active || active.principal.ownerId !== ownerId || view.state !== 'ready' || view.generation !== generation || active.generation !== generation) return false;
      return isLiveSync(active.client.getSyncState()) && !isCatchingUp(active.client);
    },
    subscribe(ownerId, generation, listener) {
      const active = runtime.active;
      if (!active || active.principal.ownerId !== ownerId || active.generation !== generation) return () => undefined;
      const publish = () => { if (runtime.active === active) listener(); };
      active.client.on(ClientEvent.Sync, publish);
      return () => { active.client.off(ClientEvent.Sync, publish); };
    },
  };

  return {
    isJoined: roomId => runtime.active?.client.getRoom(roomId)?.getMyMembership() === 'join',
    listeningMode: (roomId, userId) => runtime.active
      ? readListeningMode(runtime.active.client, roomId, userId) : DEFAULT_LISTENING_MODE,
    subscribeListeningModes(roomId, listener) {
      const active = runtime.active;
      if (!active) return () => undefined;
      const publish = (event: MatrixEvent) => {
        if (runtime.active === active && event.getRoomId() === roomId && event.getType() === EventType.RoomMember) listener();
      };
      const locks = (event: MatrixEvent, room: Room) => {
        if (runtime.active === active && room.roomId === roomId && [MODE_LOCKS_ACCOUNT_DATA_TYPE, IDLE_MUTE_ACCOUNT_DATA_TYPE].some(type => type === event.getType())) listener();
      };
      active.client.on(RoomStateEvent.Events, publish);
      active.client.on(RoomEvent.AccountData, locks);
      return () => { active.client.off(RoomStateEvent.Events, publish); active.client.off(RoomEvent.AccountData, locks); };
    },
    subscribeMembership: (roomId, listener) => runtime.active ? observeMembership(runtime.active.client, roomId, listener) : () => undefined,
    modeLocked: (roomId, userId) => !!runtime.active && readModeLocked(runtime.active.client, roomId, userId),
    idleMute: (roomId, userId) => runtime.active ? readIdleMute(runtime.active.client, roomId, userId) : DEFAULT_IDLE_MUTE_MIN,
    setListeningMode: (roomId, userId, mode, txnId, locked, idleMuteMin) => runtime.active
      ? sendListeningMode(runtime.active.client, roomId, userId, mode, txnId, locked, idleMuteMin) : Promise.resolve('failed'),
    decideApproval: (roomId, request, decision, txnId) => runtime.active
      ? sendApproval(runtime.active.client, roomId, request, decision, txnId) : Promise.resolve('failed'),
    device, room, conversations, syncStatus, participant: () => runtime.active?.actor ?? null,
    channelNames: { setOwnName: (roomId, name) => runtime.active
      ? setOwnChannelName(runtime.active.client, roomId, name) : Promise.resolve({ kind: 'error', code: 'unavailable' }) },
    channelTitles: {
      canRename: roomId => !!runtime.active && canRenameChannel(runtime.active.client, roomId),
      rename: (roomId, title) => runtime.active
        ? renameChannel(runtime.active.client, roomId, title, input.limits) : Promise.resolve({ kind: 'error', code: 'unavailable' }),
    },
    memberSince: (roomId, userId) => runtime.active ? memberSince(runtime.active.client, roomId, userId) : null,
    channelColors: (roomId, userId) => runtime.active ? readChannelColors(runtime.active.client, roomId, userId) : null,
    setChannelColors: (roomId, colors) => runtime.active ? setOwnChannelColors(runtime.active.client, roomId, colors) : Promise.resolve('failed'),
    async setArchived(roomId, archived) {
      const active = runtime.active;
      const agents = active ? await ownAgents(active, roomId) : null;
      return active && agents ? setOwnArchived(active.client, roomId, archived, agents) : 'failed';
    },
    presence: userId => runtime.active ? memberPresence(runtime.active.client, userId) : null,
    hasRead: (roomId, userId, eventId) => !!runtime.active && hasReadEvent(runtime.active.client, roomId, userId, eventId),
    typing: {
      subscribe: (roomId, onNames) => runtime.active ? subscribeTyping(runtime.active.client, roomId, onNames) : () => undefined,
      set: (roomId, typing) => { if (runtime.active) sendTyping(runtime.active.client, typingSent, roomId, typing); },
    },
    media: {
      async upload(ciphertext) {
        const active = runtime.active;
        if (!active) throw new Error('Matrix client unavailable');
        const res = await active.client.uploadContent(new Blob([new Uint8Array(ciphertext)]), { type: 'application/octet-stream', includeFilename: false });
        return res.content_uri;
      },
      async download(mxc) {
        const active = runtime.active;
        // Authenticated media (Matrix v1.11): the token goes in a header, so the URL never works on its own.
        const url = active?.client.mxcUrlToHttp(mxc, undefined, undefined, undefined, false, true, true);
        if (!active || !url) throw new Error('Matrix client unavailable');
        const res = await fetch(url, { headers: { authorization: `Bearer ${active.client.getAccessToken() ?? ''}` } });
        if (!res.ok) throw new Error(`media download failed: ${res.status}`);
        return new Uint8Array(await res.arrayBuffer());
      },
    },
    async roomParticipants(roomId, signal) {
      const active = runtime.active;
      if (!active || !active.client.getRoom(roomId)?.hasEncryptionStateEvent()) return null;
      try {
        // Lazy-loaded rooms hold only some membership events; the name prompt orders members by them (memberSince).
        try { await active.client.getRoom(roomId)?.loadMembersIfNeeded(); } catch { /* The prompt then orders unknown members last. */ }
        const joined = await active.client.getJoinedRoomMembers(roomId);
        if (signal?.aborted || runtime.active !== active) return null;
        const userIds = Object.keys(joined.joined);
        const session = participantSession(active);
        if (!session) return null;
        const mapping = await input.participants.resolve(userIds, signal, roomId, undefined, session);
        if (!mapping || !userIds.every(userId => mapping.has(userId)) || signal?.aborted || runtime.active !== active) return null;
        return userIds.map(userId => mapping.get(userId)!).filter(Boolean);
      } catch { return null; }
    },
  };
}
