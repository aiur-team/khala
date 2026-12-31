import type { ChannelColors } from '@khala/contracts/m1/colors';
import type { AgentNamesPort, ChannelNamesPort, ChannelTitlePort, MemberPresence, MediaPort, TypingPort } from '../../features/channel/ports';
import type { ProfilePort } from '../../features/profile/ports';
import type { Participant } from '@khala/contracts/m1/participants';
import type { IdleMuteMinutes, ListeningMode } from '@khala/contracts/m1/listening-mode';
// Browser composition lifecycle for the ordinary human flow. It exposes only
// verified contract ports to route composition and owns their route/device
// teardown ordering; UI modules never locate global services themselves.

import { unavailable } from '@khala/contracts/messaging/index';
import type {
  AdmissionPort,
  AuthPrincipal,
  ContentLimits,
  DevicePort,
  DeviceView,
  Disposer,
  IdentityPort,
  IdentityState,
  OperationResult,
  ParticipantView,
  RoomPort,
  RoomId,
} from '@khala/contracts/messaging/index';
import type { ChannelService } from '@khala/messaging/channels/index';
import type { ConversationIndexPort } from './conversations';
import type { SyncStatusPort } from './sync-status';

import { createHumanDeviceSession } from './device-session';
import type { TabHandoff } from './tab-handoff';
import type { HumanChannelLinks } from './channel-links';

export interface HumanApplicationPorts {
  readonly describeParticipant?: (participantId: string) => Participant | undefined;
  /** `describeParticipant` keyed by Matrix user id, for the conversation list's harness logos. */
  readonly describeMatrixUser?: (matrixUserId: string) => Participant | undefined;
  readonly agentNames?: AgentNamesPort;
  /** Sets the viewer's own name in one channel. */
  readonly channelNames?: ChannelNamesPort;
  /** Hosted only: renames a channel, for members its power levels allow. */
  readonly channelTitles?: ChannelTitlePort;
  /** When `matrixUserId` took its current name in `roomId` (its latest membership event), if known. */
  readonly memberSince?: (roomId: RoomId, matrixUserId: string) => number | null;
  /** A member's colours in one channel (#1308), from their own member event; `null` when unset. */
  readonly channelColors?: (roomId: RoomId, matrixUserId: string) => ChannelColors | null;
  /** Sets the viewer's own colours in one channel. */
  readonly setChannelColors?: (roomId: RoomId, colors: ChannelColors) => Promise<'sent' | 'failed'>;
  /** Hosted only: archives or unarchives a channel for the viewer, which also quiets their own agents there. */
  readonly setArchived?: (roomId: RoomId, archived: boolean) => Promise<'sent' | 'failed'>;
  /** Hosted Matrix presence; absent (local) or `null` (not yet known) hides the roster dot. */
  readonly presence?: (matrixUserId: string) => MemberPresence | null;
  /** Whether `matrixUserId` has read a loaded event in `roomId`. */
  readonly hasRead?: (roomId: RoomId, matrixUserId: string, eventId: string) => boolean;
  /** Hosted only: who else is typing, and the composer's own `m.typing`. */
  readonly typing?: TypingPort;
  /** Hosted only: the encrypted media repo behind image messages. */
  readonly media?: MediaPort;
  readonly profile?: ProfilePort;
  /** Current room membership, independent of asynchronous timeline loading. */
  readonly isJoined?: (roomId: RoomId) => boolean;
  /** The listening mode a Matrix user reports in `roomId`; `sync` when unknown. */
  readonly listeningMode?: (roomId: RoomId, matrixUserId: string) => ListeningMode;
  /** Hosted only: whether the viewer locked this agent's mode (set_mode refuses). */
  readonly modeLocked?: (roomId: RoomId, matrixUserId: string) => boolean;
  /** Hosted only: the listener timeout (minutes, 0 is Off) the viewer set for this agent. */
  readonly idleMute?: (roomId: RoomId, matrixUserId: string) => IdleMuteMinutes;
  readonly subscribeListeningModes?: (roomId: RoomId, listener: () => void) => Disposer;
  /** Fires when someone joins or leaves `roomId`, not when existing members are first loaded. */
  readonly subscribeMembership?: (roomId: RoomId, listener: () => void) => Disposer;
  /** Sends the owner's listening-mode command to their agent; `locked` and `idleMuteMin`, when given, change the mode lock and listener timeout. */
  readonly setListeningMode?: (roomId: RoomId, matrixUserId: string, mode: ListeningMode, txnId: string, locked?: boolean, idleMuteMin?: IdleMuteMinutes) => Promise<'sent' | 'failed'>;
  /** Posts the viewer's answer to one approval request; `txnId` makes a retry safe. */
  readonly decideApproval?: (roomId: RoomId, request: string, decision: 'approved' | 'denied', txnId: string) => Promise<'sent' | 'failed'>;
  readonly identity: IdentityPort;
  readonly device: DevicePort;
  readonly room: RoomPort & Partial<Pick<ChannelService, 'observeEntries'>>;
  readonly conversations?: ConversationIndexPort;
  /** Background message observation must not acknowledge unread messages. */
  readonly observeNotificationEntries?: ChannelService['observeEntries'];
  /** Homeserver sync liveness for the brand row's Live badge. */
  readonly syncStatus?: SyncStatusPort;
  readonly admission: AdmissionPort;
  readonly channelLinks?: HumanChannelLinks;
  readonly limits: ContentLimits;
  /** Authenticated participant mapping supplied by the live messaging adapter. */
  readonly participant?: () => ParticipantView | null;
  /** Joined Matrix members resolved through the authenticated participant directory. */
  readonly roomParticipants?: (roomId: RoomId, signal?: AbortSignal) => Promise<readonly ParticipantView[] | null>;
}

export interface HumanRouteContext extends HumanApplicationPorts {
  readonly path: string;
  readonly generation: number;
  readonly principal: AuthPrincipal;
  readonly deviceView: DeviceView & Readonly<{ state: 'ready'; deviceId: NonNullable<DeviceView['deviceId']> }>;
  /** Registers route/feature cleanup in this context's scoped lifetime. */
  registerDisposer(disposer: Disposer): Disposer;
}

type EmptySnapshot<Phase extends string> = Readonly<{
  phase: Phase;
  path: string;
  context: null;
}>;

export type HumanApplicationSnapshot =
  | EmptySnapshot<'checking_identity'>
  | EmptySnapshot<'initializing_device'>
  | EmptySnapshot<'signed_out'>
  | EmptySnapshot<'disposed'>
  | EmptySnapshot<'inactive'>
  | Readonly<{ phase: 'navigating'; path: string; context: HumanRouteContext }>
  | Readonly<{
      phase: 'unavailable';
      path: string;
      context: null;
      source: 'identity' | 'device' | 'route';
      reason: string;
      retryable: boolean;
    }>
  | Readonly<{
      phase: 'ready';
      path: string;
      context: HumanRouteContext;
    }>;

export interface HumanApplicationHandle {
  getSnapshot(): HumanApplicationSnapshot;
  subscribe(listener: () => void): Disposer;
  navigate(path: string): void;
  signOut(): Promise<OperationResult<null, never>>;
  retryDevice(): void;
  dispose(): void;
}

export type HumanApplicationOptions = Readonly<{
  initialPath?: string;
  createRouteDisposer?: (context: HumanRouteContext) => Disposer | void;
  tabHandoff?: TabHandoff;
}>;

function identityUnavailable(): IdentityState {
  return { kind: 'unavailable', retryable: true };
}

export function createHumanApplication(
  ports: HumanApplicationPorts,
  options: HumanApplicationOptions = {},
): HumanApplicationHandle {
  let path = options.initialPath ?? '/';
  let epoch = 0;
  let disposed = false;
  let identityAbort: AbortController | null = null;
  let routeScope: Set<Disposer> | null = null;
  let signOutPending: Promise<OperationResult<null, never>> | null = null;
  let signOutOperationId: string | null = null;
  let snapshot: HumanApplicationSnapshot = { phase: 'checking_identity', path, context: null };
  const listeners = new Set<() => void>();
  const deviceSession = createHumanDeviceSession(ports.device);
  let signedInOwner: AuthPrincipal['ownerId'] | null = null;

  function notify(): void {
    for (const listener of listeners) listener();
  }

  function setSnapshot(next: HumanApplicationSnapshot): void {
    if (disposed) return;
    snapshot = next;
    notify();
  }

  function deactivateRoute(): void {
    const scope = routeScope;
    routeScope = null;
    if (!scope) return;
    for (const disposer of scope) {
      try {
        disposer();
      } catch {
        // Cleanup is best-effort, but one feature cannot keep later features or
        // the identity-scoped device alive by throwing from its disposer.
      }
    }
    scope.clear();
  }

  function unavailableSnapshot(
    activePath: string,
    source: 'identity' | 'device' | 'route',
    reason: string,
    retryable = true,
  ): HumanApplicationSnapshot {
    return { phase: 'unavailable', path: activePath, context: null, source, reason, retryable };
  }

  async function readIdentity(signal: AbortSignal): Promise<IdentityState> {
    try {
      return await ports.identity.current({ signal });
    } catch {
      return identityUnavailable();
    }
  }

  /**
   * Whether another tab is known to hold (`held`) or want (`waiting`) the owner's
   * device. Without a readable lock state, the tab defers to focus as before.
   */
  async function otherTab(ownerId: AuthPrincipal['ownerId'], key: 'held' | 'waiting'): Promise<boolean> {
    let lock = null;
    try {
      lock = await options.tabHandoff?.lockState?.(ownerId) ?? null;
    } catch {
      lock = null;
    }
    return lock === null || lock[key];
  }

  /** `claim` comes from an explicit "Try again in this tab" and does not wait for focus. */
  async function synchronize(activePath: string, claim = false): Promise<void> {
    const generation = ++epoch;
    identityAbort?.abort();
    identityAbort = new AbortController();

    // Route-owned subscriptions and pending feature authority end as soon as a
    // navigation starts. The device stays leased until identity is known, so a
    // same-owner route change can reuse it without a second SDK/store.
    const previous = snapshot.phase === 'ready' || snapshot.phase === 'navigating' ? snapshot.context : null;
    const pendingSignedIn = snapshot.phase === 'initializing_device'
      || (snapshot.phase === 'unavailable' && snapshot.source !== 'identity');
    deactivateRoute();
    setSnapshot(previous ? { phase: 'navigating', path: activePath, context: previous }
      : pendingSignedIn ? { phase: 'initializing_device', path: activePath, context: null }
        : { phase: 'checking_identity', path: activePath, context: null });

    const identity = await readIdentity(identityAbort.signal);
    if (disposed || generation !== epoch) return;

    if (identity.kind !== 'signed_in') {
      signedInOwner = null;
      await deviceSession.release();
      if (disposed || generation !== epoch) return;
      setSnapshot(identity.kind === 'signed_out'
        ? { phase: 'signed_out', path: activePath, context: null }
        : unavailableSnapshot(activePath, 'identity', 'identity_unavailable'));
      return;
    }

    signedInOwner = identity.principal.ownerId;
    // An unfocused tab stays inactive only while another tab really holds the
    // device. A focus check alone reports a phantom tab whenever focus sits in
    // devtools, a browser prompt or the address bar, and nothing then resumes it.
    if (!claim && options.tabHandoff && !options.tabHandoff.isFocused() && deviceSession.current()?.state !== 'ready') {
      const held = await otherTab(identity.principal.ownerId, 'held');
      if (disposed || generation !== epoch) return;
      if (held) {
        setSnapshot({ phase: 'inactive', path: activePath, context: null });
        return;
      }
    }

    if (!previous) setSnapshot({ phase: 'initializing_device', path: activePath, context: null });
    const handoff = options.tabHandoff;
    let requestTimer: ReturnType<typeof setInterval> | null = null;
    if (handoff && deviceSession.current()?.state !== 'ready') {
      handoff.request(identity.principal.ownerId);
      // A claim can arrive before the previous tab's blur settles. Repeat only
      // while this tab remains focused and activation is still pending.
      requestTimer = setInterval(() => {
        if (!disposed && generation === epoch && (claim || handoff.isFocused())) handoff.request(identity.principal.ownerId);
      }, 200);
    }
    const result = await deviceSession.ensureReady(identity.principal).finally(() => {
      if (requestTimer) clearInterval(requestTimer);
    });
    if (disposed || generation !== epoch) return;
    // Yield a device this tab just opened only to a tab that is waiting for it.
    if (handoff && !handoff.isFocused() && await otherTab(identity.principal.ownerId, 'waiting')) {
      if (disposed || generation !== epoch) return;
      setSnapshot({ phase: 'inactive', path: activePath, context: null });
      await deviceSession.release();
      return;
    }
    if (disposed || generation !== epoch) return;

    if (result.kind !== 'ok') {
      const latest = deviceSession.current();
      const reason = result.kind === 'rejected'
        ? result.code
        : latest?.state === 'failed' && latest.reason ? latest.reason
          : result.kind === 'outcome_unknown' ? 'device_outcome_unknown' : 'device_unavailable';
      setSnapshot(unavailableSnapshot(activePath, 'device', reason));
      return;
    }
    // Reconcile with an observer notification that may have arrived after the
    // activation promise settled but before this continuation ran. Otherwise a
    // revocation in that window would be overwritten by the stale ready value.
    const deviceView = deviceSession.current() ?? result.value;
    if (deviceView.state !== 'ready' || deviceView.deviceId === null) {
      setSnapshot(unavailableSnapshot(
        activePath,
        'device',
        deviceView.reason ?? `device_${deviceView.state}`,
        deviceView.state !== 'revoked',
      ));
      return;
    }

    const scope = new Set<Disposer>();
    routeScope = scope;
    const context: HumanRouteContext = {
      ...ports,
      path: activePath,
      generation: deviceView.generation,
      principal: identity.principal,
      deviceView: deviceView as HumanRouteContext['deviceView'],
      registerDisposer(disposer) {
        if (routeScope !== scope) {
          try { disposer(); } catch { /* The route already ended. */ }
          return () => undefined;
        }
        scope.add(disposer);
        return () => {
          if (!scope.delete(disposer)) return;
          try { disposer(); } catch { /* Match aggregate cleanup semantics. */ }
        };
      },
    };

    try {
      const routeDisposer = options.createRouteDisposer?.(context);
      if (routeDisposer) context.registerDisposer(routeDisposer);
    } catch {
      deactivateRoute();
      setSnapshot(unavailableSnapshot(activePath, 'route', 'route_unavailable'));
      return;
    }
    if (disposed || generation !== epoch) {
      deactivateRoute();
      return;
    }
    setSnapshot({ phase: 'ready', path: activePath, context });
  }

  const removeDeviceListener = deviceSession.subscribe(view => {
    if (disposed || (snapshot.phase !== 'ready' && snapshot.phase !== 'navigating') || view.state === 'ready') return;
    epoch += 1;
    identityAbort?.abort();
    deactivateRoute();
    setSnapshot(unavailableSnapshot(path, 'device', view.reason ?? `device_${view.state}`, view.state !== 'revoked'));
    void deviceSession.release();
  });

  const removeTabHandoff = options.tabHandoff?.listen(ownerId => {
    if (disposed || ownerId !== signedInOwner || options.tabHandoff?.isFocused() || snapshot.phase === 'signed_out'
      || snapshot.phase === 'inactive' || snapshot.phase === 'disposed'
      || snapshot.phase === 'unavailable' && snapshot.source === 'device'
        && snapshot.reason !== 'lease_unavailable') return;
    // Remove route authority before stop publishes its transient device view.
    epoch += 1;
    identityAbort?.abort();
    deactivateRoute();
    setSnapshot({ phase: 'inactive', path, context: null });
    void deviceSession.release();
  }, () => {
    if (disposed) return;
    if (snapshot.phase === 'initializing_device' && signedInOwner) {
      options.tabHandoff?.request(signedInOwner);
    }
    if (snapshot.phase === 'inactive' || snapshot.phase === 'unavailable' && snapshot.source === 'device'
      && snapshot.reason === 'lease_unavailable') void synchronize(path);
  });

  const handle: HumanApplicationHandle = {
    getSnapshot: () => snapshot,

    subscribe(listener) {
      if (disposed) return () => undefined;
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },

    navigate(nextPath) {
      if (disposed) return;
      path = nextPath;
      void synchronize(path);
    },

    retryDevice() {
      if (disposed || snapshot.phase !== 'inactive' && (snapshot.phase !== 'unavailable' || snapshot.source !== 'device'
        || snapshot.reason !== 'lease_unavailable')) return;
      void synchronize(path, true);
    },

    signOut() {
      if (disposed) return Promise.resolve(unavailable());
      if (signOutPending) return signOutPending;
      const operationId = signOutOperationId ?? `logout_${crypto.randomUUID()}`;
      signOutOperationId = operationId;
      const pending = (async (): Promise<OperationResult<null, never>> => {
        let result: OperationResult<null, never>;
        try {
          result = await ports.identity.signOut(operationId);
        } catch {
          result = unavailable();
        }
        if (result.kind === 'ok' && !disposed) {
          epoch += 1;
          identityAbort?.abort();
          deactivateRoute();
          path = '/new';
          signedInOwner = null;
          setSnapshot({ phase: 'checking_identity', path, context: null });
          await deviceSession.release();
          setSnapshot({ phase: 'signed_out', path, context: null });
          signOutOperationId = null;
        }
        return result;
      })();
      signOutPending = pending;
      void pending.finally(() => { if (signOutPending === pending) signOutPending = null; });
      return pending;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      epoch += 1;
      identityAbort?.abort();
      identityAbort = null;
      deactivateRoute();
      snapshot = { phase: 'disposed', path, context: null };
      notify();
      listeners.clear();
      removeDeviceListener();
      removeTabHandoff?.();
      void deviceSession.dispose();
    },
  };

  void synchronize(path);
  return handle;
}
