import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { DEFAULT_IDLE_MUTE_MIN, type IdleMuteMinutes, type ListeningMode } from '@khala/contracts/m1/listening-mode';
import type { EventId, OwnerId, ParticipantId } from '@khala/contracts/messaging/ids';
import type { TimelineComposerHandle } from '../../features/timeline/TimelineScreen';
import { renderMessageContent } from '../../features/timeline/message-renderer';
import { stoppedTip, type RenameAgentResult } from '../../features/channel/AgentPresencePanel';
import { createChannelController, type ChannelController, type ChannelView } from '../../features/channel/controller';
import type { NameParticipant } from '@khala/contracts/messaging/agent-names';
import type { AgentPresenceSnapshot, ChannelNameResult, ChannelUiPort } from '../../features/channel/ports';
import { channelNamePrompts, nameAcknowledgements, type ChannelNameMember } from '../../features/channel/channel-names';
import { ChannelNameDialog, TAKEN_HERE, type ChannelNameSave } from '../../features/channel/ChannelNameDialog';
import { ChannelScreen } from '../../features/channel/ChannelScreen';
import { RenameChannel } from '../../ui/khala/RenameChannel';
import { createTimelineController } from '../../features/timeline/controller';
import { TimelineScreen } from '../../features/timeline/TimelineScreen';
import { projectTimelineNames } from '../../features/timeline/names';
import type { ParticipantView, RoomId } from '@khala/contracts/messaging/index';
import type { ChannelColors } from '@khala/contracts/m1/colors';
import { Panel } from '../../shell/Panel';
import { LoadingSpinner } from '../../ui/khala/LoadingSpinner';
import { useHumanAccount, type HumanRoomRenderer } from './mount';
import { ChannelAddAgent, ChannelInvite } from '../../features/channel/ChannelSharePanel';
import { useConversationIndex } from './ConversationIndexRoute';
import type { HumanRouteCodec } from './routes';
import { createHumanPendingSendStore } from './pending-send-store';
import { guardedListeningModeSetter } from './listening-modes';
import { useProfile } from '../../features/profile/ProfileProvider';
import { useLiveSync } from './sync-status';
import { AfterDeviceLinkPrompt } from './device-link';

const ROSTER_READ_DEADLINE_MS = 30_000;
// Presence is re-read from the synced Matrix client on every tick, which costs nothing. The directory read is a
// control-function call plus several homeserver calls, so it runs at most this often, and only in a visible tab.
// Joins, leaves and renames do not wait for it: their member events call refresh() (HumanRoom).
export const ROSTER_DIRECTORY_REFRESH_MS = 60_000;

export function hostedPresence(context: Pick<Parameters<HumanRoomRenderer>[0], 'generation' | 'roomParticipants' | 'describeParticipant' | 'presence'>, onParticipants: (participants: readonly ParticipantView[]) => void): ChannelUiPort {
  let readEpoch = 0;
  let latest: Readonly<{ roomId: RoomId; participants: readonly ParticipantView[]; at: number }> | null = null;
  const agents: ChannelUiPort['agents'] = async (roomId, signal) => {
    const epoch = ++readEpoch;
    const participants = await context.roomParticipants?.(roomId, signal);
    if (!participants) throw new Error('agent roster unavailable');
    if (!signal.aborted && epoch === readEpoch) {
      latest = { roomId, participants, at: Date.now() };
      onParticipants(participants);
    }
    return project(participants);
  };
  const project = (participants: readonly ParticipantView[]): AgentPresenceSnapshot => ({
    generation: context.generation, agents: participants.filter(item => item.kind === 'agent').map(item => {
      const detail = context.describeParticipant?.(item.participantId);
      const presence = detail?.kind === 'agent' ? context.presence?.(detail.matrixUserId) ?? null : null;
      return {
        participantId: item.participantId, ownerId: item.ownerId, displayName: item.displayName,
        ownerDisplayName: participants.find(owner => owner.kind === 'human' && owner.ownerId === item.ownerId)?.displayName ?? 'Channel member',
        connection: presence?.connection ?? 'unknown', routeLabel: 'Channel agent', lastReceipt: null, acknowledgement: 'unknown' as const,
        ...(presence?.connection === 'offline' ? { awaySince: presence.since, ...(presence.reason ? { awayReason: presence.reason } : {}) } : {}),
      };
    }),
  });
  return {
    agents,
    subscribeAgents(roomId, listener) {
      let epoch = 0;
      let request: AbortController | null = null;
      let startedAt = 0;
      // The controller's own first read covers the start, so the first directory read is a full interval away.
      const subscribedAt = Date.now();
      const timer = setInterval(() => {
        // A full directory read can take longer than this interval. Aborting it
        // on every tick would keep the human roster stale indefinitely, but the
        // signal cannot cancel the member read, so a hung one is dropped after a deadline.
        if (request && Date.now() - startedAt < ROSTER_READ_DEADLINE_MS) return;
        const cached = latest?.roomId === roomId ? latest : null;
        if (cached && (Date.now() - Math.max(cached.at, subscribedAt) < ROSTER_DIRECTORY_REFRESH_MS || globalThis.document?.hidden)) {
          listener(project(cached.participants));
          return;
        }
        request?.abort();
        const controller = request = new AbortController();
        startedAt = Date.now();
        const current = ++epoch;
        void agents(roomId, controller.signal).then(snapshot => {
          if (current === epoch && !controller.signal.aborted) listener(snapshot);
        }).catch(() => {}).finally(() => { if (request === controller) request = null; });
      }, 5_000);
      return () => { ++epoch; request?.abort(); clearInterval(timer); };
    },
    async installCommand() { throw new Error('agent onboarding unavailable'); },
  };
}


/**
 * The participants whose names outrank what older timeline events carry: roster agents, and every other human at
 * their current directory name, so a username change reaches the header, roster and mention chips without a reload.
 */
export function roomNameParticipants(agents: ChannelView['agents'], members: readonly ParticipantView[],
  viewerId: string | null): NameParticipant[] {
  return [...agents.flatMap(agent => agent.ownerId ? [{
    participantId: agent.participantId, ownerId: agent.ownerId, kind: 'agent' as const, initialName: agent.displayName,
  }] : []), ...members.filter(member => member.kind === 'human' && member.participantId !== viewerId).map(human => ({
    participantId: human.participantId, ownerId: human.ownerId, kind: 'human' as const, initialName: human.displayName,
  }))];
}

/**
 * Renames one of the viewer's agents. An agent is one member of one channel, so
 * this is its name in that channel; `roomId` keeps it unique there.
 */
export async function renameChannelAgent(context: Pick<Parameters<HumanRoomRenderer>[0], 'agentNames' | 'describeParticipant'>,
  room: Pick<ChannelController, 'getSnapshot'>, viewer: ParticipantView, participantId: ParticipantId, name: string,
  signal?: AbortSignal, roomId?: RoomId,
): Promise<RenameAgentResult> {
  const target = room.getSnapshot().agents.find(agent => agent.participantId === participantId);
  if (viewer.kind !== 'human' || target?.ownerId !== viewer.ownerId) return { kind: 'error', code: 'not_owner' };
  const detail = context.describeParticipant?.(participantId);
  if (!context.agentNames || detail?.kind !== 'agent') return { kind: 'error', code: 'unavailable' };
  return roomId === undefined ? context.agentNames.rename(detail.matrixUserId, name, signal)
    : context.agentNames.rename(detail.matrixUserId, name, signal, roomId);
}

/** The prompt's message for a failed save. */
export function channelNameSaveError(result: Extract<ChannelNameResult | RenameAgentResult, { kind: 'error' }>): string {
  if (result.code === 'name_taken') return TAKEN_HERE;
  if (result.code === 'signed_out') return 'You were signed out. Sign in again.';
  if (result.code === 'invalid_name') return 'Choose a different name.';
  return 'Couldn’t save. Try again.';
}

/** The channel's members as the name prompt sees them: this tab's just-saved names win over the roster. */
export function channelNameMembers(roster: readonly ParticipantView[], overrides: ReadonlyMap<string, string>,
  since: (participantId: string) => number | null): ChannelNameMember[] {
  return roster.map(member => ({ participantId: member.participantId, kind: member.kind, ownerId: member.ownerId,
    name: overrides.get(member.participantId) ?? member.displayName, since: since(member.participantId) }));
}

export const renderHumanRoom: HumanRoomRenderer = (context, route, navigate, routes) => (
  <HumanRoom key={`${context.principal.ownerId}:${context.generation}:${route.roomId}`} context={context} roomId={route.roomId}
    {...(navigate && routes ? { navigate, routes } : {})} />
);

function HumanRoom({ context, roomId, navigate, routes }: {
  context: Parameters<HumanRoomRenderer>[0];
  roomId: Parameters<HumanRoomRenderer>[1]['roomId'];
  navigate?: (path: string) => void;
  routes?: HumanRouteCodec;
}) {
  const conversations = useConversationIndex(context);
  // Updates the instant a Profile save succeeds, so the viewer sees their own choice at once.
  const { initials: viewerInitials, color: viewerColor, username } = useProfile();
  const markRead = useCallback((eventId: EventId) => context.conversations?.markRead?.(
    context.principal.ownerId, context.generation, roomId, eventId), [context, roomId]);
  const selectedConversation = conversations?.find(item => item.id === roomId);
  const timeline = useMemo(
    () => createTimelineController(context.room, roomId, { generation: context.generation, pageSize: 50 }),
    [context.generation, context.room, roomId],
  );
  const [creatorOwnerId, setCreatorOwnerId] = useState<OwnerId | null>(null);
  const [controlForbidden, setControlForbidden] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    void context.room.administration?.creator(roomId, { signal: abort.signal }).then(result => {
      if (abort.signal.aborted) return;
      if (result.kind === 'ok') setCreatorOwnerId(result.value);
      else if (result.kind === 'rejected' && result.code === 'forbidden') setControlForbidden(true);
    }).catch(() => {});
    return () => abort.abort();
  }, [context.room, roomId]);
  const deviceId = context.device.current().deviceId;
  const pendingStore = useMemo(() => deviceId === null ? undefined
    : createHumanPendingSendStore(context.principal.ownerId, deviceId, roomId),
  [context.principal.ownerId, deviceId, roomId]);
  const participantScope = JSON.stringify([context.principal.ownerId, context.generation, roomId]);
  const [participantRoster, setParticipantRoster] = useState<Readonly<{
    scope: string; participants: readonly ParticipantView[];
  }> | null>(null);
  const room = useMemo(
    () => createChannelController(hostedPresence(context, participants => setParticipantRoster(current =>
      current?.scope === participantScope && JSON.stringify(current.participants) === JSON.stringify(participants)
        ? current : { scope: participantScope, participants })),
      { roomId, generation: context.generation }),
    [context, roomId, participantScope],
  );
  useEffect(() => () => {
    timeline.dispose();
    room.dispose();
  }, [room, timeline]);
  const account = useHumanAccount();
  const viewer = context.participant?.() ?? null;
  // No sync port (local mode) means nothing to catch up on.
  const catchingUp = !useLiveSync(context) && context.syncStatus !== undefined;
  const timelineData = useSyncExternalStore(timeline.subscribe, timeline.getSnapshot, timeline.getSnapshot);
  const lostAccess = controlForbidden || timelineData.membership === 'left' || timelineData.membership === 'revoked';
  useEffect(() => {
    if (lostAccess && navigate && routes) navigate(routes.conversationsPath());
  }, [lostAccess, navigate, routes]);
  const presence = useSyncExternalStore(room.subscribe, room.getSnapshot, room.getSnapshot);
  const extraParticipants = roomNameParticipants(presence.agents,
    participantRoster?.scope === participantScope ? participantRoster.participants : [], viewer?.participantId ?? null);
  // Joins and leaves show no pill, so they refresh the directory from the member event itself.
  useEffect(() => context.subscribeMembership?.(roomId, () => room.refresh?.()), [context, room, roomId]);
  // A rename pill means the directory changed: read it now rather than at the next poll.
  // Keyed on the newest such event, not a count: the first load and older history pages add member rows too,
  // and the controller's own first read already covers those.
  const newestMemberEvent = timelineData.phase === 'loading' ? undefined
    : (timelineData.rows ?? []).flatMap(row => row.kind === 'channel_event' && row.content.kind === 'member' ? [row.eventId] : []).at(-1) ?? null;
  const seenMemberEvent = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (newestMemberEvent === undefined) return;
    const previous = seenMemberEvent.current;
    seenMemberEvent.current = newestMemberEvent;
    if (previous !== undefined && newestMemberEvent !== previous) room.refresh?.();
  }, [newestMemberEvent, room]);
  const matrixUserId = (participantId: string) => context.describeParticipant?.(participantId)?.matrixUserId;
  const modeFor = (participantId: string): ListeningMode => {
    const userId = matrixUserId(participantId);
    return userId && context.listeningMode ? context.listeningMode(roomId, userId) : 'sync';
  };
  const lockedFor = context.modeLocked ? (participantId: string): boolean => {
    const userId = matrixUserId(participantId);
    return !!userId && context.modeLocked!(roomId, userId);
  } : undefined;
  const idleMuteFor = context.idleMute ? (participantId: string): IdleMuteMinutes => {
    const userId = matrixUserId(participantId);
    return userId ? context.idleMute!(roomId, userId) : DEFAULT_IDLE_MUTE_MIN;
  } : undefined;
  const subscribeModes = useCallback((listener: () => void) => context.subscribeListeningModes?.(roomId, listener) ?? (() => undefined),
    [context, roomId]);
  // Re-renders the roster when any agent's reported mode changes.
  const modesSnapshot = () => presence.agents.map(agent => modeFor(agent.participantId) + (lockedFor?.(agent.participantId) ? '!' : '') + (idleMuteFor?.(agent.participantId) ?? '')).join();
  useSyncExternalStore(subscribeModes, modesSnapshot, modesSnapshot);
  // Each human's colours here (#1308), from their own member event, by owner id; the same member-state subscription.
  const colorsSnapshot = () => JSON.stringify(context.channelColors ? [
    ...(viewer ? [viewer] : []), ...(participantRoster?.scope === participantScope ? participantRoster.participants : [])]
    .flatMap(member => {
      const userId = member.kind === 'human' ? matrixUserId(member.participantId) : undefined;
      const colors = userId ? context.channelColors!(roomId, userId) : null;
      return colors ? [[member.ownerId, colors]] : [];
    }) : []);
  const colorsKey = useSyncExternalStore(subscribeModes, colorsSnapshot, colorsSnapshot);
  const channelColors = useMemo(() => {
    const byOwner = new Map<string, ChannelColors>(JSON.parse(colorsKey) as [string, ChannelColors][]);
    return (ownerId: string) => byOwner.get(ownerId) ?? null;
  }, [colorsKey]);
  // Names this tab just set through the rename API. They show at once, ahead of
  // the participant directory and the agent's Matrix display name, and drop once
  // a presence read reports the same name.
  const [renamed, setRenamed] = useState<ReadonlyMap<ParticipantId, string>>(new Map());
  useEffect(() => {
    const participants = participantRoster?.participants;
    if (!participants || renamed.size === 0) return;
    const settled = [...renamed].filter(([participantId, name]) =>
      participants.some(item => item.participantId === participantId && item.displayName === name));
    if (settled.length > 0) setRenamed(current => new Map([...current].filter(([participantId]) => !settled.some(([id]) => id === participantId))));
  }, [participantRoster, renamed]);
  // The viewer's name in this channel, when it differs from their username: one they just saved here
  // (shown at once, dropped once the roster agrees), else the roster's channel-scoped name.
  const [ownName, setOwnName] = useState<string | null>(null);
  const roster = participantRoster?.scope === participantScope ? participantRoster.participants : null;
  const rosterSelf = viewer ? roster?.find(member => member.participantId === viewer.participantId) : undefined;
  useEffect(() => { if (ownName !== null && rosterSelf?.displayName === ownName) setOwnName(null); }, [ownName, rosterSelf?.displayName]);
  const channelName = ownName ?? (rosterSelf && username && rosterSelf.displayName !== username ? rosterSelf.displayName : null);
  const channelViewer = useMemo(() => viewer && channelName && channelName !== viewer.displayName ? { ...viewer, displayName: channelName } : viewer,
    [viewer, channelName]);
  const acknowledgements = useMemo(() => nameAcknowledgements(context.principal.ownerId, roomId), [context.principal.ownerId, roomId]);
  const [, setAcknowledged] = useState(0);
  const projectedNames = channelViewer ? projectTimelineNames(timelineData.nameHistory ?? timelineData.items, channelViewer, extraParticipants).currentNames : undefined;
  const currentNames = projectedNames && renamed.size > 0 ? new Map([...projectedNames, ...renamed]) : projectedNames;
  const baseDescribe = context.describeParticipant;
  const describeParticipant = useMemo(() => baseDescribe && ((participantId: string) => {
    const detail = baseDescribe(participantId);
    const name = renamed.get(participantId as ParticipantId);
    return detail?.kind === 'agent' && name !== undefined ? { ...detail, displayName: name } : detail;
  }), [baseDescribe, renamed]);
  const composer = useRef<TimelineComposerHandle>(null);
  if (context.conversations && conversations === undefined) {
    return <LoadingSpinner />;
  }
  if (context.conversations && conversations === null) {
    return <Panel heading="Conversation unavailable"><p role="alert">Channel access could not be checked. Try reloading.</p></Panel>;
  }
  if (lostAccess) return null;
  if (viewer === null) {
    return (
      <Panel heading="Conversation unavailable">
        <p role="alert">Participant attribution is unavailable for this session.</p>
      </Panel>
    );
  }

  const linkSource = context.admission ? { admission: context.admission, roomId,
    ...(context.channelLinks ? { channelLinks: context.channelLinks } : {}) } : null;
  // Only the viewer's own name, or their own agents', is ever prompted for, and only when it collides here.
  const sinceOf = (participantId: string) => {
    const userId = matrixUserId(participantId);
    return userId && context.memberSince ? context.memberSince(roomId, userId) : null;
  };
  const prompt = roster ? channelNamePrompts({
    members: channelNameMembers(roster, new Map([...renamed, ...(ownName ? [[viewer.participantId, ownName] as const] : [])]), sinceOf),
    viewerParticipantId: viewer.participantId, viewerOwnerId: viewer.ownerId, acknowledged: acknowledgements.has,
  }).find(item => item.kind === 'human' ? context.channelNames : context.agentNames) ?? null : null;
  const saveChannelName: ChannelNameSave = async (name, signal) => {
    if (!prompt) return { kind: 'ok' };
    if (prompt.kind === 'human') {
      const result: ChannelNameResult = await context.channelNames?.setOwnName(roomId, name, signal) ?? { kind: 'error', code: 'unavailable' };
      if (result.kind === 'error') return { kind: 'error', message: channelNameSaveError(result) };
      setOwnName(result.name);
      room.refresh?.();
      return { kind: 'ok' };
    }
    const participantId = prompt.participantId as ParticipantId;
    let saved = name;
    if (name !== prompt.name) {
      const result = await renameChannelAgent(context, room, viewer, participantId, name, signal, roomId);
      if (result.kind === 'error') return { kind: 'error', message: channelNameSaveError(result) };
      saved = result.name;
      setRenamed(current => new Map([...current, [participantId, saved]]));
      room.refresh?.();
    }
    acknowledgements.add(participantId, saved);
    setAcknowledged(count => count + 1);
    return { kind: 'ok' };
  };
  const channelTitles = context.channelTitles;
  return (<>
    <ChannelScreen
      title={selectedConversation?.title ?? (account === 'local_owner' ? 'Channel' : 'Encrypted conversation')}
      controller={room}
      {...(channelTitles?.canRename(roomId) ? { renderRename: (close: () => void) => <RenameChannel title={selectedConversation?.title ?? ''}
        maxBytes={context.limits.maxRoomTitleBytes} rename={title => channelTitles.rename(roomId, title)} onDone={close} /> } : {})}
      {...(creatorOwnerId ? { creatorOwnerId } : {})}
      {...(context.room.administration && creatorOwnerId === viewer.ownerId ? { onRemoveHuman: async (ownerId: string) => {
        const result = await context.room.administration!.removeHuman({ roomId, ownerId: ownerId as OwnerId });
        if (result.kind !== 'ok') return 'failed' as const;
        room.refresh?.();
        return 'removed' as const;
      } } : {})}
      {...(context.room.administration?.removeAgent ? { onRemoveAgent: async (participantId: string) => {
        const detail = context.describeParticipant?.(participantId);
        if (detail?.kind !== 'agent') return 'failed' as const;
        const result = await context.room.administration!.removeAgent!({ roomId, userId: detail.matrixUserId });
        if (result.kind !== 'ok') return 'failed' as const;
        room.refresh?.();
        return 'removed' as const;
      } } : {})}
      {...(context.room.administration?.addDebugAgent ? { onAddDebugAgent: async () => (
        await context.room.administration!.addDebugAgent!(roomId)).kind === 'ok' ? 'asked' as const : 'failed' as const } : {})}
      viewerOwnerId={viewer.ownerId}
      viewerName={channelViewer?.displayName ?? viewer.displayName}
      viewerEmail={context.principal.verifiedEmail}
      viewerInitials={viewerInitials}
      viewerParticipantId={viewer.participantId}
      viewerColor={viewerColor}
      channelColors={channelColors}
      {...(context.setChannelColors ? { onSetChannelColors: (colors: ChannelColors) => context.setChannelColors!(roomId, colors) } : {})}
      {...(participantRoster?.scope === participantScope ? { humanParticipants: participantRoster.participants
        .filter(participant => participant.kind === 'human' && participant.participantId !== viewer.participantId) } : {})}
      {...(currentNames ? { currentNames } : {})}
      {...(describeParticipant ? { describeParticipant } : {})}
      modeFor={modeFor}
      {...(lockedFor ? { lockedFor } : {})}
      {...(idleMuteFor ? { idleMuteFor } : {})}
      {...(context.setListeningMode ? { onSetMode: guardedListeningModeSetter({ roomId, viewer, matrixUserId,
        ownerOf: participantId => room.getSnapshot().agents.find(agent => agent.participantId === participantId)?.ownerId,
        joined: () => context.isJoined?.(roomId) ?? timeline.getSnapshot().membership === 'joined', send: context.setListeningMode }) } : {})}
      {...(context.agentNames ? { renameAgent: async (participantId: ParticipantId, name: string, signal?: AbortSignal) => {
        const result = await renameChannelAgent(context, room, viewer, participantId, name, signal, roomId);
        if (result.kind === 'ok') {
          setRenamed(current => new Map([...current, [participantId, result.name]]));
          room.refresh?.();
        }
        return result;
      } } : {})}
      recentActivity={(participantId, render) => timelineData.items
        .flatMap(item => item.content.kind === 'text' && item.ref.authorParticipantId === participantId
          ? [{ id: item.ref.eventId, at: item.receivedAt, body: renderMessageContent(item.content, render) }] : [])
        .slice(-3).reverse()}
      onMention={label => composer.current?.insertMention(label)}
      onRosterOpen={() => composer.current?.closeChips()}
      {...(navigate && routes ? { onBack: () => navigate(routes.conversationsPath()) } : {})}
      {...(linkSource ? {
        renderShare: () => <ChannelInvite key={`${context.principal.ownerId}:${context.generation}:${roomId}`} {...linkSource}
          administration={context.room.administration} />,
        renderAddAgent: () => <ChannelAddAgent key={`${context.principal.ownerId}:${context.generation}:${roomId}`} {...linkSource} />,
      } : {})}
      renderTimeline={(openParticipant, openInvite, onMentionRoster) => (
        <TimelineScreen key={JSON.stringify([context.principal.ownerId, deviceId, context.generation, roomId])}
          onReadLatest={markRead} catchingUp={catchingUp} controller={timeline} roomPort={context.room} roomId={roomId} viewer={channelViewer ?? viewer} viewerInitials={viewerInitials} composerRef={composer}
          extraParticipants={extraParticipants} onOpenParticipant={openParticipant} onMentionRoster={onMentionRoster}
          {...(participantRoster?.scope === participantScope ? { members: participantRoster.participants } : {})}
          {...(openInvite ? { onInvite: openInvite } : {})}
          {...(describeParticipant ? { describeParticipant } : {})}
          {...(context.hasRead ? { seenBy: (eventId: EventId) => presence.agents.flatMap(agent => {
            const userId = matrixUserId(agent.participantId);
            return userId && context.hasRead!(roomId, userId, eventId) ? [agent.participantId] : [];
          }) } : {})}
          agentState={participantId => {
            const agent = presence.agents.find(item => item.participantId === participantId);
            return agent ? { mode: modeFor(participantId), offline: stoppedTip(agent) } : undefined;
          }}
          {...(context.typing ? { typing: context.typing } : {})}
          {...(context.media ? { media: context.media } : {})}
          approvals={{
            viewerUserId: matrixUserId(viewer.participantId),
            userIdOf: matrixUserId,
            nameOf: userId => {
              const detail = context.describeMatrixUser?.(userId);
              return detail && detail.kind !== 'unknown' ? detail.displayName : undefined;
            },
            ...(context.decideApproval ? { decide: (request: string, decision: 'approved' | 'denied') =>
              context.decideApproval!(roomId, request, decision, `approval-${crypto.randomUUID()}`) } : {}),
          }}
          {...(pendingStore ? { pendingStore } : {})}
          unreadableActivity={selectedConversation?.preview === null && selectedConversation.timestamp !== null} />
      )}
    />
    <AfterDeviceLinkPrompt>{prompt ? <ChannelNameDialog key={JSON.stringify([prompt.participantId, prompt.name, prompt.reason])} prompt={prompt}
      onSave={saveChannelName} onDismiss={() => { acknowledgements.add(prompt.participantId, prompt.name); setAcknowledged(count => count + 1); }} /> : null}</AfterDeviceLinkPrompt>
  </>);
}
