import type { Participant } from '@khala/contracts/m1/participants';
import { dedupeByKey } from '@khala/contracts/m1/channel-event';
import { ChannelEventPill } from './ChannelEventPill';
// The route panel: attributed rows, pagination that preserves the reader's
// anchor, a jump-to-latest affordance, and a composer that reconciles each
// local send against its durable event. App-owned controls (the optional
// review-action slot) render outside the message-content renderer, so
// message syntax can never create them (KTD4).

import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type HTMLAttributes, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import type { EventId, ParticipantId, RoomId } from '@khala/contracts/messaging/ids';
import type { EventRef, MessageContent, ParticipantView, ChannelPort, TimelineItem } from '@khala/contracts/messaging/index';
import type { ReceiptEvidenceController, ReceiptEvidenceView } from '../receipt-evidence/controller';
import { type EvidenceUnit, isInlineUnit } from '../receipt-evidence/model';
import { EvidenceAccess, EvidenceAnnouncer, EvidenceGroup, InlineEvidence } from '../receipt-evidence/ReceiptEvidence';
import { attributionFor, ownershipLabel } from './attribution';
import type { TimelineController } from './controller';
import { renderMessageContent, type RenderOptions } from './message-renderer';
import { currentMentionTargets, segmentMentions, type MentionCandidate } from './mentions';
import { createLatestReadTracker } from './read-latest';
import { anchorToTopVisible, firstVisibleIndex, NEAR_BOTTOM_PX, pinAfterScroll, prefetchDistancePx, restoreScrollTop } from './scroll-anchor';
import { isReconciled, retrySend, sendDraft, type PendingSend } from './send';
import type { ReaderAnchor } from './model';
import type { MediaPort, TypingPort } from '../../ui/conversation/ports';
import { IMAGE_ERROR_TEXT, loadedImage, loadImage, prepareImage, rememberImage, saveImage, uploadImage, type PreparedImage } from './image-media';
import type { ImageRef } from '@khala/contracts/m1/image';
import { ChatMessage, type MentionTarget } from '../../ui/conversation';
import { ChatSystemEvent } from '../../ui/conversation';
import type { ThreadRowName } from '../../ui/conversation/ChatMessage';
import { Avatar } from '../../ui/khala/Avatar';
import { clockLabel, dayLabel, dayTime, type TimeOptions } from '../../ui/khala/format-time';
import { LoadingSpinner } from '../../ui/khala/LoadingSpinner';
import { ChevronDownIcon, RestoreIcon, UserXIcon } from '../../ui/khala/icons';
import { humanColorOf, ownerColorOf, useHumanColor, colorSwatch, type ResolvedHumanColor } from '../../ui/khala/human-colors';
import { buildIdBadgeResolver, harnessLogo, humanInitials, initials, ownerInitials } from '../../ui/khala/identity';
import { computeRuns, type RunInput, type RunPosition } from './runs';
import { projectTimelineNames } from './names';
import { createLongPress } from './long-press';
import { sameValue } from './same-value';
import { indexReplies, snippet } from './replies';
import type { NameParticipant } from '@khala/contracts/messaging/agent-names';
import type { ListeningMode } from '@khala/contracts/m1/listening-mode';
import { foldApprovals, type Approval } from '@khala/contracts/m1/channel-event';
import { ApprovalCard, type ApprovalsPort } from './ApprovalCard';
import { TimelineComposer, type TimelineComposerHandle } from './TimelineComposer';

export type { TimelineComposerHandle } from './TimelineComposer';

/** An agent chip's mode icon and not-running tooltip. */
const agentTarget = (state: Readonly<{ mode: ListeningMode; offline?: string | undefined }> | undefined) =>
  state ? { mode: state.mode, ...(state.offline ? { offline: state.offline } : {}) } : {};

export interface TimelineScreenProps {
  describeParticipant?: (participantId: ParticipantId) => Participant | undefined;
  controller: TimelineController;
  /** Persist the latest event only after the focused viewer has seen it. */
  onReadLatest?: (eventId: EventId) => void | Promise<void>;
  /** The client is replaying a backlog after a reconnect; new rows land in one update once it ends. */
  catchingUp?: boolean;
  roomPort: Pick<ChannelPort, 'send'>;
  roomId: RoomId;
  /** The signed-in human whose composer this is; used only for the local echo's byline. */
  viewer: ParticipantView;
  /** The viewer's chosen initials; own-agent badges otherwise use the agent name. */
  viewerInitials?: string | null;
  extraParticipants?: readonly NameParticipant[];
  /** The channel's members in member order: the mention chips follow it, and owner badges name them (§3, §9). */
  members?: readonly ParticipantView[];
  /** Rendered per row, outside the message-content renderer, keyed by exact `EventRef`. */
  renderReviewAction?: (ref: EventRef) => ReactNode;
  /**
   * Why sending is paused (for example, the transport is reconnecting). The draft
   * stays editable; Send and Retry stay disabled until this is `null` again.
   */
  sendBlockedReason?: string | null;
  /** Keeps unreconciled sends across a reload so a retry reuses the same `clientTxnId`. */
  pendingStore?: PendingSendStore;
  /** The owner's durable receipt evidence for this channel; absent means none is shown. */
  evidence?: ReceiptEvidenceController;
  /** The room index has encrypted activity that this device cannot preview. */
  unreadableActivity?: boolean;
  /** Lets the room's detail pane and roster reach the composer. */
  composerRef?: Ref<TimelineComposerHandle>;
  /** A name, avatar or `@mention` was activated. KM-183 opens the detail pane. */
  onOpenParticipant?: (participantId: string) => void;
  /** Receives the `@mention` roster on change, so the detail pane's Recent in Khala draws the same chips. */
  onMentionRoster?: (roster: readonly MentionCandidate[]) => void;
  /** Participants whose read receipt covers `eventId`; a message shows "Seen by" for the ones it @mentions. */
  seenBy?: (eventId: EventId) => readonly string[];
  /** Hosted only: an agent's listening mode and, when it is not running, the tooltip that greys its chip and avatars. */
  agentState?: (participantId: string) => Readonly<{ mode: ListeningMode; offline?: string | undefined }> | undefined;
  /** Hosted only: shows who else is typing and sends the viewer's own typing state. */
  typing?: TypingPort;
  /** Hosted only: the encrypted media repo. Without it there is no "+" button and images show by name. */
  media?: MediaPort;
  /** Shows approval requests as cards; without it they stay plain event pills. */
  approvals?: ApprovalsPort;
  /** The empty thread's Invite button. KM-183 opens the invite popover. */
  onInvite?: () => void;
  /** The clock for day separator labels; tests pin it. */
  now?: () => Date;
  /** Fixtures and tests pass UTC; the product uses the viewer's local time. */
  timeOptions?: TimeOptions;
}

/** A per-row DOM id for the link that opened an evidence group, so back can return to it. */
function evidenceLinkId(unit: EvidenceUnit, eventId: string): string {
  return `${unit.id}-from-${eventId.replace(/[^A-Za-z0-9-]/g, character => `_${character.charCodeAt(0).toString(16)}_`)}`;
}

const EVIDENCE_RETURN = 'khalaEvidenceReturn';

type EvidenceLayout = Readonly<{
  inline: ReadonlyMap<string, EvidenceUnit>;
  /** Groups rendered before their earliest loaded member row. */
  groupsBefore: ReadonlyMap<string, readonly EvidenceUnit[]>;
  /** Every loaded member row's non-inline groups. */
  memberOf: ReadonlyMap<string, readonly EvidenceUnit[]>;
}>;

/**
 * Places each unit against the loaded rows. A group is anchored before its
 * earliest loaded member, so loading an older page moves it rather than losing
 * it, and a member link is only exposed while its target is rendered.
 */
function layoutEvidence(units: readonly EvidenceUnit[], loaded: readonly string[]): EvidenceLayout {
  const position = new Map(loaded.map((eventId, index) => [eventId, index]));
  const inline = new Map<string, EvidenceUnit>();
  const groupsBefore = new Map<string, EvidenceUnit[]>();
  const memberOf = new Map<string, EvidenceUnit[]>();
  for (const unit of units) {
    const members = unit.eventIds.filter(eventId => position.has(eventId));
    if (members.length === 0) continue;
    if (isInlineUnit(unit)) {
      inline.set(members[0]!, unit);
      continue;
    }
    const first = members.reduce((earliest, eventId) => (position.get(eventId)! < position.get(earliest)! ? eventId : earliest));
    groupsBefore.set(first, [...(groupsBefore.get(first) ?? []), unit]);
    for (const eventId of members) memberOf.set(eventId, [...(memberOf.get(eventId) ?? []), unit]);
  }
  return { inline, groupsBefore, memberOf };
}

const NO_EVIDENCE: ReceiptEvidenceView = { status: 'ready', units: [], announcement: null };
const noEvidenceSubscribe = () => () => undefined;

export interface PendingSendStore {
  load(): readonly PendingSend[];
  save(pending: readonly PendingSend[]): void;
}

/** A send interrupted by a reload may have landed; only a retry of the same transaction can tell. */
function restored(entry: PendingSend): PendingSend {
  return entry.phase === 'pending' ? { ...entry, phase: 'outcome_unknown' } : entry;
}

const distanceFromEnd = (list: HTMLElement) => list.scrollHeight - list.scrollTop - list.clientHeight;

/** Glides the list to its end; jumps when the reader prefers reduced motion. */
function scrollToLatest(list: HTMLElement): void {
  const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (typeof list.scrollTo === 'function') list.scrollTo({ top: list.scrollHeight, behavior: reduce ? 'auto' : 'smooth' });
  else list.scrollTop = list.scrollHeight;
}

function newClientTxnId(): string {
  return `txn_${crypto.randomUUID()}`;
}

/** The single §7.4 receipt after the viewer's last message. Never "Read". */
function receiptFor(phase: PendingSend['phase'] | 'reconciled'): Readonly<{ text: string; failed: boolean }> {
  switch (phase) {
    case 'pending':
      return { text: 'Sending…', failed: false };
    case 'failed':
      return { text: 'Not sent', failed: true };
    case 'outcome_unknown':
      return { text: 'Delivery unknown', failed: true };
    default:
      return { text: 'Delivered', failed: false };
  }
}

function lastIndexOf<T>(list: readonly T[], test: (value: T) => boolean): number {
  for (let index = list.length - 1; index >= 0; index -= 1) if (test(list[index]!)) return index;
  return -1;
}

const isUnresolved = (phase: PendingSend['phase']) => phase === 'failed' || phase === 'outcome_unknown';

/** `Claude · Kevin` → label `Claude`, owner `Kevin` (C4 display names). */
function splitAgentName(name: string): Readonly<{ label: string; owner: string | null }> {
  const at = name.indexOf(' · ');
  return at === -1 ? { label: name, owner: null } : { label: name.slice(0, at), owner: name.slice(at + 3) || null };
}

const firstName = (name: string) => name.trim().split(/\s+/u)[0] ?? name;

/** A calendar day key in the viewer's own time zone, or in `options.timeZone`. */
const dayKey = (date: Date, options: TimeOptions) => options.timeZone
  ? date.toLocaleDateString('en-CA', { timeZone: options.timeZone })
  : `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;

/** Everything the thread needs to draw one participant: name line, avatar and mention target. */
type Identity = Readonly<{
  participantId: string;
  ownerId: string;
  kind: 'human' | 'agent' | 'unknown';
  /** The full display name, before any collision suffix. */
  fullName: string;
  label: string;
  hue: number;
  idBadge: string | undefined;
  ownerLabel: string | null;
  ownerHue: number;
  /** The owner's swatch, for an agent's owner badge. */
  ownerSwatch: string | undefined;
  /** As the viewer sees them: a human's own colour, an agent's own colour (#1308); `null` for an unknown participant. */
  color: ResolvedHumanColor | null;
  harness: Extract<Participant, { kind: 'agent' }>['harness'] | undefined;
  isViewerOwned: boolean;
  /** A human's chosen initials. */
  chosenInitials: string | null;
  /** An agent's owner's chosen initials, from the participant details. */
  ownerChosenInitials: string | null;
}>;

type ReadableItem = Extract<TimelineItem, { content: { kind: 'text' } }>;

type ThreadEntry =
  | Readonly<{ type: 'message'; key: string; run: RunInput; /** `solo` draws the row in the focus layer: no action handlers, review slot or evidence. Several `tiles` replace the bubble with a grid. */ render: (run: RunPosition, solo?: boolean, tiles?: readonly ReadableItem[]) => ReactNode; receipt?: PendingSend['phase'] | 'reconciled';
    /** A captionless image with nothing under it: its own bubble, so consecutive ones can share one row as a grid. */ tile?: ReadableItem; tiles?: readonly ReadableItem[] }>
  | Readonly<{ type: 'break'; key: string; node: ReactNode }>;

/** A message drawn alone in the focus layer: its own run, name and avatar shown. */
const SOLO_RUN: RunPosition = { first: true, mid: false, lastOf: true, showName: true, showAvatar: true, ghost: false };

const CAN_COMPOSE: ReadonlySet<string> = new Set(['joining', 'joined']);

/**
 * Narrows a `TimelineItem` to its decryptable branch. `ChannelPort.timeline`/`observe` never
 * yield an `unavailable` item today (KHA-105 landed the contract shape; KHA-123 renders
 * text only), but a future producer may, and an `UnavailableEventRef` cannot reach
 * `renderReviewAction`, which is keyed by `EventRef`.
 */
function isReadableItem(item: TimelineItem): item is ReadableItem {
  return item.content.kind === 'text';
}

/** Row callbacks; one object for the screen's lifetime, so rows never re-render for them. */
type RowActions = Readonly<{
  open: (participantId: string) => void;
  openMenu: (eventId: EventId, bubble: HTMLElement) => void;
  reply: (eventId: EventId) => void;
  dropPop: (id: string) => void;
  openEvidence: (unit: EvidenceUnit, linkId: string) => void;
  press: ReturnType<typeof createLongPress>;
}>;

/** The faded parent above a reply: who and what it quotes, and the thread it opens. */
type QuoteData = Readonly<{ who: string | null; text: string; thread: EventId }>;

/** Hold (pointer or touch), right-click, Enter or Shift+F10 opens the bubble's action menu. */
function bubbleFor(eventId: EventId, { press, openMenu }: RowActions): HTMLAttributes<HTMLDivElement> {
  return {
    tabIndex: 0, 'aria-haspopup': 'menu', 'aria-keyshortcuts': 'Shift+F10',
    onPointerDown: event => {
      if (event.button !== 0) return;
      const bubble = event.currentTarget;
      press.down(event.clientX, event.clientY, () => openMenu(eventId, bubble));
    },
    onPointerMove: event => press.move(event.clientX, event.clientY),
    onPointerUp: press.cancel, onPointerCancel: press.cancel, onPointerLeave: press.cancel,
    onClickCapture: event => {
      if (!press.consumeClick()) return;
      event.preventDefault();
      event.stopPropagation();
    },
    onContextMenu: event => {
      // A desktop text selection keeps the browser's own menu (copy, search).
      if (window.getSelection()?.isCollapsed === false) return;
      event.preventDefault();
      press.cancel();
      openMenu(eventId, event.currentTarget);
    },
    onKeyDown: event => {
      if (event.target !== event.currentTarget) return;
      if (event.key !== 'Enter' && event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
      event.preventDefault();
      openMenu(eventId, event.currentTarget);
    },
  };
}

/** The faded parent above a reply, iOS-style; activating it opens the thread. */
function quoteNode(quote: QuoteData | null, reply: RowActions['reply']): ReactNode {
  if (!quote) return null;
  return <button type="button" className="kh-quote" aria-label={`Reply to ${quote.who ?? 'an earlier message'}: ${quote.text}. Open thread`}
    onClick={() => reply(quote.thread)}>
    {quote.who ? <b dir="auto">{quote.who}</b> : null}<span className="kh-quote__text" dir="auto">{quote.text}</span>
  </button>;
}

function avatarFor(identity: Identity, ghost: boolean, ownerBadge: string, offline: string | undefined, open: RowActions['open']): ReactNode {
  if (identity.kind === 'unknown') {
    return <span className={`kh-av${ghost ? ' ghost' : ''}`} style={{ '--h': identity.hue } as CSSProperties} aria-hidden="true">
      <span className="kh-ini">{initials(identity.label)}</span>
    </span>;
  }
  if (identity.kind === 'human') {
    return <Avatar kind="human" label={identity.label} hue={identity.hue} initials={humanInitials(identity.label, identity.chosenInitials)} ghost={ghost}
      swatch={colorSwatch(identity.color)} onClick={() => open(identity.participantId)} />;
  }
  return <Avatar kind="agent" label={`${identity.label} details`} hue={identity.hue} ownerHue={identity.ownerHue} ownerSwatch={identity.ownerSwatch} swatch={colorSwatch(identity.color)}
    ownerInitials={ownerBadge} logo={identity.harness ? harnessLogo(identity.harness) : null}
    initials={initials(identity.label)} ghost={ghost} offline={offline} onClick={() => open(identity.participantId)} />;
}

type MessageRowProps = Readonly<{
  item: TimelineItem;
  run: RunPosition;
  solo: boolean;
  tiles: readonly ReadableItem[] | undefined;
  isViewer: boolean;
  identity: Identity;
  /** The name line without its click handler; `opens` is whose details it opens. */
  name: ThreadRowName;
  opens: string | null;
  ownerBadge: string;
  offline: string | undefined;
  pop: boolean;
  replyCount: number;
  quote: QuoteData | null;
  inlineEvidence: EvidenceUnit | undefined;
  memberOf: readonly EvidenceUnit[];
  evidenceStatus: ReceiptEvidenceView['status'];
  seen: readonly string[];
  renderOptions: RenderOptions;
  timeOptions: TimeOptions;
  renderReviewAction: ((ref: EventRef) => ReactNode) | undefined;
  actions: RowActions;
}>;

/**
 * One message row, memoized on its data: the screen re-derives every row's props on each
 * render, and a row whose props are structurally unchanged (a publish of other rows,
 * typing, receipts, scrolling) is skipped.
 */
const MessageRow = memo(function MessageRow({ item, run, solo, tiles, isViewer, identity, name, opens, ownerBadge, offline, pop, replyCount, quote,
  inlineEvidence, memberOf, evidenceStatus, seen, renderOptions, timeOptions, renderReviewAction, actions }: MessageRowProps) {
  const eventId = item.ref.eventId;
  const grid = tiles && tiles.length > 1 ? <div className="kh-grid">{tiles.map(tile => <div key={tile.ref.eventId} className="kh-b" data-event-id={tile.ref.eventId}
    {...bubbleFor(tile.ref.eventId, actions)}>{renderMessageContent(tile.content, renderOptions)}</div>)}</div> : undefined;
  return <ChatMessage id={eventId} run={run} sender={isViewer ? 'me' : identity.kind === 'human' ? 'human' : 'agent'}
    {...(identity.kind === 'agent' ? { agentOwner: { yours: identity.isViewerOwned, hue: identity.hue, tint: identity.color?.tint } }
      : { humanColor: identity.color })}
    time={item.receivedAt} timeOptions={timeOptions} name={opens === null ? name : { ...name, onClick: () => actions.open(opens) }}
    avatar={avatarFor(identity, run.ghost, ownerBadge, offline, actions.open)}
    pop={pop} onPopEnd={() => actions.dropPop(eventId)} className="timeline__row"
    bubble={solo || grid ? undefined : bubbleFor(eventId, actions)}
    quote={quoteNode(quote, actions.reply)}
    after={solo ? null : <>
      {replyCount > 0 ? <button type="button" className="kh-replies" onClick={() => actions.reply(eventId)}>
        {replyCount} {replyCount === 1 ? 'Reply' : 'Replies'}</button> : null}
      {isReadableItem(item) && renderReviewAction ? <div className="timeline__review-slot">{renderReviewAction(item.ref)}</div> : null}
      {inlineEvidence ? <InlineEvidence unit={inlineEvidence} status={evidenceStatus} /> : null}
      {seen.length > 0 ? <p className="kh-seen">Seen by {seen.join(', ')}</p> : null}
      {memberOf.map(unit => {
        const linkId = evidenceLinkId(unit, eventId);
        return (
          <a
            key={unit.id}
            id={linkId}
            className="timeline__evidence-link"
            href={`#${unit.id}`}
            onClick={event => {
              event.preventDefault();
              actions.openEvidence(unit, linkId);
            }}
          >
            View batch evidence
          </a>
        );
      })}
    </>}>
    {grid ?? (isReadableItem(item) ? renderMessageContent(item.content, renderOptions)
      : <p className="message-content__unavailable">Content unavailable.</p>)}
  </ChatMessage>;
}, (previous, next) => sameValue(previous, next, 3));

/** Who else is typing; subscribes on its own, so a typing change renders only this line. */
function TypingLine({ typing, roomId }: Readonly<{ typing: TypingPort | undefined; roomId: RoomId }>) {
  const [typers, setTypers] = useState<readonly string[]>([]);
  useEffect(() => typing?.subscribe(roomId, setTypers), [typing, roomId]);
  return typers.length > 0 ? <p className="kh-typers" aria-live="polite">{typingLabel(typers)}</p> : null;
}

export function TimelineScreen({
  describeParticipant, controller, onReadLatest, catchingUp = false, roomPort, roomId, viewer, viewerInitials = null, extraParticipants = [], members = [], renderReviewAction, sendBlockedReason = null, pendingStore, evidence,
  unreadableActivity = false, composerRef, onOpenParticipant, onMentionRoster, onInvite, seenBy, agentState, typing, media, approvals, now = () => new Date(), timeOptions = {},
}: TimelineScreenProps) {
  const colorFor = useHumanColor();
  const data = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const hydratingBacklog = controller.isHydratingBacklog();
  const rows = useMemo(() => dedupeByKey(data.rows ?? data.items.map(item => ({ kind: 'message' as const, item })),
    // Another event with the same key must not hide a request.
    row => row.kind === 'channel_event' && row.content.kind !== 'approval_request' ? row.content.key : undefined), [data.rows, data.items]);
  const evidenceView = useSyncExternalStore(
    evidence?.subscribe ?? noEvidenceSubscribe,
    evidence?.getSnapshot ?? (() => NO_EVIDENCE),
    evidence?.getSnapshot ?? (() => NO_EVIDENCE),
  );
  const evidenceLayout = useMemo(
    () => layoutEvidence(evidenceView.units, rows.flatMap(row => row.kind === 'message' ? [row.item.ref.eventId] : [])),
    [rows, evidenceView.units],
  );

  useEffect(() => {
    void evidence?.refresh();
  }, [evidence]);

  // Back from an evidence group returns focus to the exact row link that opened it.
  useEffect(() => {
    if (!evidence) return undefined;
    const onPopState = (event: PopStateEvent) => {
      const state: unknown = event.state;
      const returnTo = typeof state === 'object' && state !== null ? (state as Record<string, unknown>)[EVIDENCE_RETURN] : undefined;
      const target = typeof returnTo === 'string' ? document.getElementById(returnTo) : null;
      if (target) {
        target.scrollIntoView({ block: 'nearest' });
        if (listRef.current) readHere(listRef.current);
        target.focus();
      }
    };
    addEventListener('popstate', onPopState);
    return () => removeEventListener('popstate', onPopState);
  }, [evidence]);

  // The images waiting to send. Their object URLs are the composer previews, revoked once removed or sent.
  const [attachments, setAttachments] = useState<readonly { image: PreparedImage; url: string }[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const previews = useRef(new Set<string>());
  useEffect(() => {
    const kept = new Set(attachments.map(item => item.url));
    for (const url of previews.current) if (!kept.has(url)) URL.revokeObjectURL(url);
    previews.current = kept;
  }, [attachments]);
  useEffect(() => () => { for (const url of previews.current) URL.revokeObjectURL(url); }, []);
  const attach = useCallback(async (files: readonly File[]) => {
    setAttachError(null);
    // Prepared together so the picked order is kept; one bad file does not drop the others.
    const prepared = await Promise.all(files.map(file => prepareImage(file)));
    const failed = prepared.find(item => 'error' in item);
    if (failed && 'error' in failed) setAttachError(IMAGE_ERROR_TEXT[failed.error]);
    const added = prepared.flatMap(image => 'error' in image ? []
      : [{ image, url: URL.createObjectURL(new Blob([new Uint8Array(image.bytes)], { type: image.mimetype })) }]);
    if (added.length > 0) setAttachments(current => [...current, ...added]);
  }, []);
  const loadImageFor = useCallback((image: ImageRef) => loadImage(media!, image), [media]);
  // iOS Messages: hold a bubble for its action menu; Reply keeps the thread in focus over a blurred timeline.
  const [focus, setFocus] = useState<Readonly<{ mode: 'menu' | 'reply'; eventId: EventId }> | null>(null);
  const press = useMemo(() => createLongPress(), []);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const closeFocus = () => {
    if (focus?.mode === 'menu') menuTriggerRef.current?.focus();
    setFocus(null);
  };
  useEffect(() => {
    if (focus?.mode === 'reply') document.getElementById('kh-input')?.focus();
  }, [focus]);
  // Every send keeps its own row by `clientTxnId` until reconciled: a later
  // send never silently replaces an earlier failed/outcome_unknown one (R3).
  const [pendingList, setPendingList] = useState<readonly PendingSend[]>(() => pendingStore?.load().map(restored) ?? []);
  const pendingListRef = useRef(pendingList);
  const [atLatest, setAtLatest] = useState(true);
  // `.pop` (§7.5) marks rows that arrive live while the reader is at latest,
  // once: each id is dropped again when its animation ends.
  const [popIds, setPopIds] = useState<ReadonlySet<string>>(() => new Set());
  const seenRef = useRef<Set<string> | null>(null);
  const dropPop = useCallback((id: string) => setPopIds(current => {
    if (!current.has(id)) return current;
    const next = new Set(current);
    next.delete(id);
    return next;
  }), []);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const loadingOlderRef = useRef(false);
  const previousScrollTopRef = useRef(0);
  const listRef = useRef<HTMLOListElement | null>(null);
  // Where the reader is: pinned to the latest message, or a row and its offset.
  // Only the reader's own upward scroll un-pins; history pages, late decrypts,
  // images and re-renders are put back to this after they land.
  const readerRef = useRef<ReaderAnchor>({ atLatest: true });
  // The scrollHeight our smooth glide to latest is heading for; rows landing mid-glide make it stale.
  const glideHeightRef = useRef<number | null>(null);
  const glideToLatest = useCallback((list: HTMLElement) => {
    readerRef.current = { atLatest: true };
    setAtLatest(true);
    glideHeightRef.current = distanceFromEnd(list) >= 2 ? list.scrollHeight : null;
    scrollToLatest(list);
  }, []);
  const jumpToLatest = () => {
    if (listRef.current) glideToLatest(listRef.current);
  };
  /** Remembers the top visible row, so content landing above it or in it cannot move it. */
  const readHere = useCallback((list: HTMLElement) => {
    const rows = list.querySelectorAll<HTMLElement>('[data-event-id]');
    const index = firstVisibleIndex(rows.length, at => rows[at]!.offsetTop + rows[at]!.offsetHeight, list.scrollTop);
    const row = index === -1 ? undefined : rows[index];
    readerRef.current = anchorToTopVisible((row?.dataset.eventId ?? null) as EventId | null, row ? row.offsetTop - list.scrollTop : 0);
    setAtLatest('atLatest' in readerRef.current);
  }, []);
  // Rows call back through this; the latest `onOpenParticipant` is read when a name is activated.
  const onOpenParticipantRef = useRef(onOpenParticipant);
  useLayoutEffect(() => { onOpenParticipantRef.current = onOpenParticipant; });
  const actions = useMemo<RowActions>(() => ({
    open: participantId => onOpenParticipantRef.current?.(participantId),
    openMenu: (eventId, bubble) => {
      menuTriggerRef.current = bubble;
      setFocus({ mode: 'menu', eventId });
    },
    reply: eventId => setFocus({ mode: 'reply', eventId }),
    dropPop,
    openEvidence: (unit, linkId) => {
      const current: unknown = history.state;
      history.replaceState({ ...(typeof current === 'object' && current !== null ? current : {}), [EVIDENCE_RETURN]: linkId }, '');
      history.pushState(null, '', `#${unit.id}`);
      const heading = document.getElementById(`${unit.id}-heading`);
      heading?.scrollIntoView({ block: 'start' });
      if (listRef.current) readHere(listRef.current);
      heading?.focus();
    },
    press,
  }), [dropPop, press, readHere]);
  /** Puts the viewport back where the reader is after anything changed the list's content or size. */
  const keepPosition = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const reader = readerRef.current;
    if ('atLatest' in reader) {
      if (glideHeightRef.current === list.scrollHeight) return;
      glideHeightRef.current = null;
      if (distanceFromEnd(list) >= 1) list.scrollTop = list.scrollHeight;
    } else {
      const top = restoreScrollTop(reader, eventId => list.querySelector<HTMLElement>(`[data-event-id="${CSS.escape(eventId)}"]`)?.offsetTop ?? null);
      if (top !== null && Math.abs(top - list.scrollTop) >= 1) list.scrollTop = top;
    }
    // Our own adjustment is not the reader scrolling.
    previousScrollTopRef.current = list.scrollTop;
  }, []);
  const resizeRef = useRef<{ observer: ResizeObserver; observed: WeakSet<Element> } | null>(null);
  // After every render, and whenever the list or a row resizes (images, late decrypts, the composer).
  useLayoutEffect(() => {
    keepPosition();
    const list = listRef.current;
    if (!list) return;
    resizeRef.current ??= { observer: new ResizeObserver(keepPosition), observed: new WeakSet() };
    const { observer, observed } = resizeRef.current;
    for (const element of [list, ...list.children]) {
      if (observed.has(element)) continue;
      observed.add(element);
      observer.observe(element);
    }
  });
  useEffect(() => () => resizeRef.current?.observer.disconnect(), []);

  const canCompose = data.membership === null || CAN_COMPOSE.has(data.membership);
  const sendBlocked = sendBlockedReason !== null;

  const updatePending = useCallback((update: (list: readonly PendingSend[]) => readonly PendingSend[]) => {
    const next = update(pendingListRef.current);
    if (next === pendingListRef.current) return;
    pendingListRef.current = next;
    // A reload may happen before React's next effect. Persist each accepted
    // event ID before publishing the state change to the UI.
    pendingStore?.save(next);
    setPendingList(next);
  }, [pendingStore]);

  useEffect(() => {
    pendingStore?.save(pendingListRef.current);
  }, [pendingStore]);

  useEffect(() => {
    controller.setReaderAtLatest(atLatest);
  }, [atLatest, controller]);

  const readLatest = useMemo(() => onReadLatest ? createLatestReadTracker(onReadLatest) : null, [onReadLatest]);
  const latestRow = rows.at(-1);
  const latestEventId = latestRow ? latestRow.kind === 'message' ? latestRow.item.ref.eventId : latestRow.eventId : null;
  useEffect(() => {
    const list = listRef.current;
    if (!list || !readLatest || !latestEventId || data.phase !== 'ready' || !canCompose) return;
    let frame = 0;
    const check = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const row = list.querySelector<HTMLElement>(`[data-event-id="${CSS.escape(latestEventId)}"]`);
        const bounds = list.getBoundingClientRect();
        const end = row?.getBoundingClientRect();
        readLatest(latestEventId, {
          atLatest: atLatest && distanceFromEnd(list) < NEAR_BOTTOM_PX,
          focused: document.visibilityState === 'visible' && document.hasFocus(),
          visible: !!end && end.bottom <= bounds.bottom + 1 && end.bottom > bounds.top,
        });
      });
    };
    check();
    list.addEventListener('scroll', check);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    const resize = new ResizeObserver(check);
    resize.observe(list);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      list.removeEventListener('scroll', check);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [atLatest, canCompose, data.phase, latestEventId, readLatest]);

  // Requests the first history page once on mount so a fresh channel has a
  // cursor to page from; pagination-request state otherwise stays local.
  useEffect(() => {
    void controller.loadInitialBacklog();
  }, [controller]);

  useEffect(() => {
    const reconciled = pendingList.filter(entry => isReconciled(entry, data.items));
    if (reconciled.length === 0) return;
    updatePending(list => list.filter(entry => !isReconciled(entry, data.items)));
  }, [data.items, pendingList, updatePending]);

  // Before paint, so a live row never flashes in ahead of its pop.
  useLayoutEffect(() => {
    const ids = rows.map(row => row.kind === 'message'
      ? { id: row.item.ref.eventId as string, txn: row.item.clientTxnId }
      : { id: row.eventId as string, txn: null });
    const seen = seenRef.current;
    if (seen === null) {
      if (ids.length > 0) seenRef.current = new Set(ids.map(entry => entry.id));
      return;
    }
    // Older pages prepend; only rows after the newest already-seen one are live.
    const lastSeen = lastIndexOf(ids, entry => seen.has(entry.id));
    // A reconciled echo of the viewer's own send already popped as its pending row.
    const arrived = lastSeen === -1 ? [] : ids.slice(lastSeen + 1).filter(entry => !(entry.txn && seen.has(entry.txn)));
    for (const entry of ids) seen.add(entry.id);
    if (atLatest && arrived.length > 0) setPopIds(current => new Set([...current, ...arrived.map(entry => entry.id)]));
  }, [rows, atLatest]);

  const handleLoadOlder = useCallback(async () => {
    if (controller.isHydratingBacklog() || loadingOlderRef.current || data.nextCursor === null || data.phase !== 'ready') return;
    loadingOlderRef.current = true;
    setIsLoadingOlder(true);
    try {
      await controller.loadOlder();
    } finally {
      loadingOlderRef.current = false;
      setIsLoadingOlder(false);
    }
  }, [controller, data.nextCursor, data.phase]);

  // Pages older history one request at a time: while raw pages project to too
  // few rows to scroll, and while a reader who scrolled up is within two
  // screens of the top of what is loaded. A failed page stops this until a retry.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const prefetch = () => {
      if (hydratingBacklog) return;
      const short = list.clientHeight > 0 && list.scrollHeight <= list.clientHeight + 80;
      const nearTop = !('atLatest' in readerRef.current) && list.scrollTop < prefetchDistancePx(list.clientHeight);
      if (short || nearTop) void handleLoadOlder();
    };
    prefetch();
    const observer = new ResizeObserver(prefetch);
    observer.observe(list);
    return () => observer.disconnect();
  }, [controller, data.phase, handleLoadOlder, hydratingBacklog, isLoadingOlder]);

  async function handleSend(draft: string, clearDraft: () => void): Promise<void> {
    const body = draft.trim();
    const pending = attachments;
    if ((!body && pending.length === 0) || uploading || !canCompose || sendBlocked || pendingListRef.current.some(entry =>
      entry.phase !== 'accepted' && !isReconciled(entry, data.items))) return;
    let images: ImageRef[] = [];
    if (pending.length > 0 && media) {
      // Upload first: each message then retries like any other, reusing its mxc URL and key.
      setUploading(true);
      setAttachError(null);
      try { images = await Promise.all(pending.map(item => uploadImage(media, item.image))); } catch { setAttachError(IMAGE_ERROR_TEXT.upload_failed); return; } finally { setUploading(false); }
      images.forEach((image, index) => rememberImage(image, new Blob([new Uint8Array(pending[index]!.image.bytes)], { type: image.mimetype })));
      setAttachments([]);
    }
    const contents = draftContents(body, images, focus?.mode === 'reply' ? focus.eventId : undefined);
    setFocus(null);
    const sends = contents.map(content => ({ clientTxnId: newClientTxnId(), content, phase: 'pending' as const }));
    for (const { clientTxnId } of sends) seenRef.current?.add(clientTxnId);
    // The viewer's own send brings them to latest.
    if (listRef.current) glideToLatest(listRef.current);
    setPopIds(current => new Set([...current, ...sends.map(send => send.clientTxnId)]));
    updatePending(list => [...list, ...sends]);
    clearDraft();
    // In order, one at a time, so the channel shows them as picked.
    for (const { clientTxnId, content } of sends) {
      const result = await sendDraft(roomPort as ChannelPort, roomId, clientTxnId, content);
      updatePending(list => list.map(entry => (entry.clientTxnId === clientTxnId ? result : entry)));
    }
  }

  async function handleRetry(entry: PendingSend): Promise<void> {
    if ((entry.phase !== 'failed' && entry.phase !== 'outcome_unknown') || sendBlocked) return;
    updatePending(list => list.map(item => (item.clientTxnId === entry.clientTxnId ? { ...item, phase: 'pending' } : item)));
    const result = await retrySend(roomPort as ChannelPort, roomId, entry);
    updatePending(list => list.map(item => (item.clientTxnId === entry.clientTxnId ? result : item)));
  }

  const names = projectTimelineNames(data.nameHistory ?? data.items, viewer, extraParticipants);
  // While encrypted history is still being scanned, the persisted participant
  // name is a better provisional label than implying that the key is missing.
  const namesUnavailable = data.namesReady === false && data.nameScan !== 'checking';
  const showRow = (row: HTMLElement) => {
    row.scrollIntoView({ block: 'center' });
    if (listRef.current) readHere(listRef.current);
    row.tabIndex = -1;
    row.focus({ preventScroll: true });
  };
  const showEvent = (eventId: string) => {
    const row = listRef.current?.querySelector<HTMLElement>(`[data-event-id="${CSS.escape(eventId)}"]`);
    if (row) showRow(row);
  };
  const revealedNotification = useRef<string | null>(null);
  // Notification clicks may arrive before this channel's async history does.
  useEffect(() => {
    const reveal = () => {
      const hash = globalThis.location?.hash ?? '';
      if (!hash.startsWith('#message=')) return;
      if (revealedNotification.current === hash) return;
      let eventId: string;
      try { eventId = decodeURIComponent(hash.slice('#message='.length)); } catch { return; }
      const row = listRef.current?.querySelector<HTMLElement>(`[data-event-id="${CSS.escape(eventId)}"]`);
      if (row) {
        revealedNotification.current = hash;
        showRow(row);
      } else if (data.nextCursor !== null) void controller.loadOlder();
    };
    reveal();
    window.addEventListener('hashchange', reveal);
    return () => window.removeEventListener('hashchange', reveal);
  }, [controller, data.items, data.nextCursor]);

  const attributed = new Map(names.events.map(event => [event.eventId, event]));

  /** C3 details first, then the name replay at `eventId` (or the current name for the roster). */
  function fullNameFor(participant: Pick<ParticipantView, 'participantId' | 'kind' | 'displayName'>, eventId: string | null): string {
    const detail = describeParticipant?.(participant.participantId);
    if (detail?.kind === 'unknown') return 'Unknown';
    if (detail?.kind === 'agent') return detail.displayName;
    if (namesUnavailable && participant.kind === 'agent') return 'Agent name unavailable';
    if (eventId === null) return names.currentNames.get(participant.participantId) ?? participant.displayName;
    const event = attributed.get(eventId as EventId);
    return event?.kind === 'message' ? event.authorName : participant.displayName;
  }

  // Everyone the thread can name or mention: the viewer, channel members in member order, speakers and roster agents.
  const rosterParticipants = new Map<string, ParticipantView>();
  for (const participant of [viewer, ...members, ...data.items.map(item => item.participant)]) {
    if (!rosterParticipants.has(participant.participantId)) rosterParticipants.set(participant.participantId, participant);
  }
  for (const participant of extraParticipants) {
    if (!rosterParticipants.has(participant.participantId)) rosterParticipants.set(participant.participantId,
      { ...viewer, participantId: participant.participantId, ownerId: participant.ownerId, kind: participant.kind, displayName: participant.initialName });
  }
  const resolveIdBadge = buildIdBadgeResolver([
    ...data.items.map(item => ({ ...item.participant, displayName: fullNameFor(item.participant, item.ref.eventId) })),
    ...[...rosterParticipants.values()].map(participant => ({ ...participant, displayName: fullNameFor(participant, null) })),
  ]);

  const ownerCandidates = [...rosterParticipants.values()].filter(participant => participant.kind === 'human')
    .map(participant => ({ ownerId: participant.ownerId, displayName: fullNameFor(participant, null), initials: chosenInitialsOf(participant) }));
  /** The `.kh-own` badge uses chosen initials or the agent name for own agents, and the owner's initials for others. */
  const ownerBadge = (identity: Identity) => identity.isViewerOwned ? viewerInitials ?? (identity.kind === 'agent' ? initials(identity.label) : 'YO')
    : identity.kind === 'agent' ? ownerInitials({ ownerId: identity.ownerId, label: identity.ownerLabel ?? '?', chosen: identity.ownerChosenInitials },
      ownerCandidates)
    : humanInitials(identity.label, identity.chosenInitials);

  /** A human's chosen initials: the viewer's from their profile, anyone else's from the participant details. */
  function chosenInitialsOf(participant: Pick<ParticipantView, 'participantId'>): string | null {
    if (participant.participantId === viewer.participantId) return viewerInitials;
    const detail = describeParticipant?.(participant.participantId);
    return detail?.kind === 'human' ? detail.initials ?? null : null;
  }

  function identityFor(participant: ParticipantView, fullName: string): Identity {
    const detail = describeParticipant?.(participant.participantId);
    const isViewerOwned = participant.ownerId === viewer.ownerId;
    // The human's colour as this viewer sees it (operator request 2026-10-02: per-human colours); for an agent, its owner's.
    const ownerColor = colorFor(participant.ownerId, participant.kind === 'agent' ? ownerColorOf(detail) : humanColorOf(detail));
    const color = participant.kind === 'agent' ? colorFor(participant.ownerId, ownerColorOf(detail), participant.participantId) : ownerColor;
    const shared = { participantId: participant.participantId, ownerId: participant.ownerId, fullName, ownerHue: ownerColor.hue, ownerSwatch: ownerColor.tint, isViewerOwned,
      chosenInitials: participant.kind === 'human' ? chosenInitialsOf(participant) : null,
      ownerChosenInitials: detail?.kind === 'agent' ? detail.ownerInitials ?? null : null };
    if (detail?.kind === 'unknown') {
      return { ...shared, kind: 'unknown', label: 'Unknown', hue: 0, color: null, idBadge: undefined, ownerLabel: null, harness: undefined };
    }
    // Names that collide across owners get the shared `.kh-id` owner suffix (roster and detail match).
    const idBadge = resolveIdBadge({ ownerId: participant.ownerId, displayName: fullName });
    if (participant.kind === 'human') {
      return { ...shared, kind: 'human', label: fullName, idBadge, ownerLabel: null, harness: undefined, hue: color.hue, color };
    }
    const split = splitAgentName(fullName);
    return { ...shared, kind: 'agent', label: split.label, idBadge, color, hue: color.hue,
      ownerLabel: detail?.kind === 'agent' ? detail.ownerLabel : split.owner ?? (isViewerOwned ? firstName(viewer.displayName) : null),
      harness: detail?.kind === 'agent' ? detail.harness : undefined };
  }

  /** A row's name line; the row adds the click that opens the participant. */
  function nameLine(identity: Identity, participant: ParticipantView, time: string): ThreadRowName {
    const ownership = identity.kind === 'unknown' ? 'unknown participant' : ownershipLabel(attributionFor(participant, viewer.ownerId));
    const tag: ThreadRowName['tag'] = identity.kind === 'unknown' ? null : identity.kind;
    return {
      label: identity.label, hue: identity.hue, tag,
      ...(identity.idBadge ? { idBadge: identity.idBadge } : {}),
      ariaLabel: `${identity.label}${identity.idBadge ? ` ${identity.idBadge}` : ''}, ${ownership.charAt(0).toLocaleLowerCase('en-US')}${ownership.slice(1)}, ${clockLabel(new Date(time), timeOptions)}`,
    };
  }

  /** The viewer's own name line: `Me`, mirrored right by `.kh-row.me`; a pending send has no time yet. */
  let viewerHue: number | undefined;
  function meName(time?: string): ThreadRowName {
    viewerHue ??= identityFor(viewer, fullNameFor(viewer, null)).hue;
    return { label: 'Me', hue: viewerHue, tag: null,
      ariaLabel: time ? `Me, ${clockLabel(new Date(time), timeOptions)}` : 'Me' };
  }

  /** The quoted parent of a reply; with the parent not loaded, the thread opens on the reply itself. */
  function quoteFor(parentId: EventId, replyId: EventId): QuoteData {
    const parent = itemsById.get(parentId);
    return {
      who: parent ? identityFor(parent.participant, fullNameFor(parent.participant, parent.ref.eventId)).label : null,
      text: parent && isReadableItem(parent) ? snippet(parent.content.body) : 'Earlier message',
      thread: parent ? parentId : replyId,
    };
  }

  // The KM-184 chips and the renderer's `@mention` matching share one roster.
  const mentionTargets: MentionTarget[] = [...rosterParticipants.values()].flatMap(participant => {
    const identity = identityFor(participant, fullNameFor(participant, null));
    if (identity.kind === 'unknown') return [];
    const isViewer = participant.participantId === viewer.participantId;
    const label = identity.kind === 'agent' ? identity.label : firstName(identity.label);
    return [{
      id: identity.participantId, kind: identity.kind, label, display: identity.idBadge ? `${label} ${identity.idBadge}` : label,
      hue: identity.hue, ownerHue: identity.kind === 'agent' ? identity.ownerHue : identity.hue,
      // An agent chip's swatch fills its owner badge.
      ...(identity.kind === 'agent' ? identity.ownerSwatch ? { swatch: identity.ownerSwatch } : {} : identity.color ? { swatch: identity.color.tint } : {}),
      ownerInitials: ownerBadge(identity),
      ...(identity.harness ? { harness: identity.harness } : {}), ownerId: identity.ownerId, isViewer,
      ...(identity.kind === 'agent' ? agentTarget(agentState?.(identity.participantId)) : {}),
    }];
  });
  const mentionKey = JSON.stringify(mentionTargets.map(target => [target.label, target.id, target.kind, target.hue]));
  // A stable array per roster, so `segmentMentions` compiles its matcher once.
  const mentionRoster = useMemo(() => (JSON.parse(mentionKey) as [string, string, 'human' | 'agent', number][])
    .map(([label, participantId, kind, hue]) => ({ label, participantId, kind, hue })), [mentionKey]);
  useEffect(() => { onMentionRoster?.(mentionRoster); }, [mentionRoster, onMentionRoster]);
  // Speakers who left (removed, kicked) stay in the roster for old messages, but get no chip.
  const chipTargets = currentMentionTargets(mentionTargets, members.length === 0 ? null
    : new Set([viewer, ...members, ...extraParticipants].map(participant => participant.participantId)));
  const canOpenParticipant = onOpenParticipant !== undefined;
  const renderOptions = useMemo<RenderOptions>(() => ({ mentions: mentionRoster, ...(canOpenParticipant ? { onOpenParticipant: actions.open } : {}),
    ...(media ? { loadImage: loadImageFor } : {}) }), [actions, canOpenParticipant, loadImageFor, media, mentionRoster]);

  const itemsById = new Map(data.items.map(entry => [entry.ref.eventId as string, entry]));
  const replies = useMemo(() => indexReplies(data.items.flatMap(entry => isReadableItem(entry)
    ? [{ id: entry.ref.eventId as string, parent: entry.content.inReplyTo }] : [])), [data.items]);

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  }

  // A `failed` or `outcome_unknown` send keeps its body in the pending row, but
  // Send must stay disabled while it's unresolved: otherwise the reader could
  // submit the same text again under a fresh `clientTxnId`, duplicating a
  // send that may already have gone through (AE2). Only Retry — which reuses
  // the original `clientTxnId` — may resolve it.
  const visiblePending = pendingList.filter(entry => !isReconciled(entry, data.items));
  const anySendUnresolved = visiblePending.some(entry => entry.phase !== 'accepted');
  const focusCandidate = focus ? itemsById.get(focus.eventId) : undefined;
  const focusTarget = focusCandidate && isReadableItem(focusCandidate) ? focusCandidate : undefined;
  const focusImage = focusTarget?.content.image;

  const approvalRequests = new Map<string, Approval>(approvals ? foldApprovals(rows.flatMap(row => row.kind === 'channel_event' ? [{
    eventId: row.eventId, sender: approvals.userIdOf(row.participant.participantId) ?? '', at: row.receivedAt, content: row.content }] : []))
    .map(approval => [approval.request, approval]) : []);
  const waitingForViewer = [...approvalRequests.values()].filter(approval => !approval.decision && approval.to !== '' && approval.to === approvals?.viewerUserId);
  const loadedIds = new Set<string>(rows.map(row => row.kind === 'message' ? row.item.ref.eventId : row.eventId));

  // Flatten rows into thread entries: day separators and events break runs (§7.1, §8).
  const today = now();
  const entries: ThreadEntry[] = [];
  let lastDay: string | null = null;
  const separateDay = (date: Date) => {
    const key = dayKey(date, timeOptions);
    if (key === lastDay) return;
    lastDay = key;
    entries.push({ type: 'break', key: `day-${entries.length}-${key}`, node: <li className="kh-day" role="separator">
      <b>{dayLabel(date, today, timeOptions)}</b> {dayTime(date, timeOptions)}
    </li> });
  };
  for (const row of rows) {
    if (row.kind === 'channel_event') {
      const approval = approvalRequests.get(row.eventId);
      if (approvals && approval) {
        const asker = identityFor(row.participant, fullNameFor(row.participant, null));
        entries.push({ type: 'break', key: row.eventId, node: <ApprovalCard approval={approval} url={row.content.url} port={approvals}
          asker={<><b>{asker.label}</b>{asker.kind !== 'agent' ? null : asker.isViewerOwned ? ' (your agent)' : asker.ownerLabel ? ` (${asker.ownerLabel}’s agent)` : ' (agent)'}</>}
          blocked={sendBlocked} timeOptions={timeOptions} onShowAbout={loadedIds.has(approval.about) ? () => showEvent(approval.about) : undefined} /> });
        continue;
      }
      // A decision shows on its card. One that does not count shows nowhere, so it can never pass for an approval.
      if (approvals && row.content.kind === 'approval') continue;
      entries.push({ type: 'break', key: row.eventId, node: <ChannelEventPill id={row.eventId}
        content={row.content} senderName={row.participant.displayName} receivedAt={row.receivedAt}
        timeOptions={timeOptions} /> });
      continue;
    }
    if (row.kind === 'unavailable') {
      entries.push({ type: 'break', key: row.eventId, node: <li data-event-id={row.eventId}
        className="kh-ev kh-ev--static message-content__unavailable">Message unavailable on this device.</li> });
      continue;
    }
    const item = row.item;
    const eventId = item.ref.eventId;
    const nameEvent = attributed.get(eventId);
    if (item.content.kind === 'agent_name_snapshot') continue;
    if (item.content.kind === 'agent_rename') {
      if (data.namesReady !== false && nameEvent?.kind === 'agent_rename') {
        entries.push({ type: 'break', key: eventId, node: <ChatSystemEvent id={eventId} previousName={nameEvent.previousName}
          name={nameEvent.name} actor={nameEvent.actorName} time={item.receivedAt} timeOptions={timeOptions} /> });
      }
      continue;
    }
    for (const unit of evidence ? evidenceLayout.groupsBefore.get(eventId) ?? [] : []) {
      entries.push({ type: 'break', key: unit.id, node: <li className="timeline__evidence-group">
        <EvidenceGroup unit={unit} status={evidenceView.status} />
      </li> });
    }
    separateDay(new Date(item.receivedAt));
    // `.me` is the viewer's own human messages only; the viewer's agents are ordinary agent rows.
    const isViewer = item.participant.kind === 'human' && item.participant.participantId === viewer.participantId;
    const identity = identityFor(item.participant, fullNameFor(item.participant, eventId));
    const inlineEvidence = evidence ? evidenceLayout.inline.get(eventId) : undefined;
    const memberOf = evidence ? evidenceLayout.memberOf.get(eventId) ?? [] : [];
    const readers = seenBy && item.content.kind === 'text' && item.content.body.includes('@') ? seenBy(eventId) : [];
    const seen = readers.length === 0 ? [] : [...new Set(segmentMentions((item.content as { body: string }).body, mentionRoster)
      .flatMap(segment => 'mention' in segment && readers.includes(segment.participantId) ? [segment.mention] : []))];
    const replyCount = replies.counts.get(eventId) ?? 0;
    const tileable = isReadableItem(item) && item.content.image && item.content.body === item.content.image.name && !item.content.inReplyTo
      && replyCount === 0 && !renderReviewAction && !inlineEvidence && memberOf.length === 0 && seen.length === 0;
    // Plain data and stable callbacks only, so `MessageRow` can skip an unchanged row.
    const rowProps = {
      item, isViewer, identity, renderOptions, timeOptions, renderReviewAction, actions, replyCount, inlineEvidence, memberOf, seen,
      name: isViewer ? meName(item.receivedAt) : nameLine(identity, item.participant, item.receivedAt),
      opens: isViewer ? viewer.participantId : identity.kind === 'unknown' ? null : identity.participantId,
      ownerBadge: identity.kind === 'agent' ? ownerBadge(identity) : '',
      offline: identity.kind === 'agent' ? agentState?.(identity.participantId)?.offline : undefined,
      pop: popIds.has(eventId),
      quote: isReadableItem(item) && item.content.inReplyTo ? quoteFor(item.content.inReplyTo, eventId) : null,
      evidenceStatus: evidenceView.status,
    };
    entries.push({
      type: 'message', key: eventId, run: { kind: 'message', participantId: item.participant.participantId, isViewer },
      ...(isViewer ? { receipt: 'reconciled' as const } : {}),
      ...(tileable ? { tile: item } : {}),
      render: (run, solo = false, tiles) => <MessageRow {...rowProps} run={run} solo={solo} tiles={tiles} />,
    });
  }
  for (const entry of visiblePending) {
    separateDay(today);
    const retryLabel = entry.phase === 'outcome_unknown' ? 'Check delivery' : 'Retry';
    entries.push({
      type: 'message', key: entry.clientTxnId, receipt: entry.phase,
      run: { kind: 'message', participantId: viewer.participantId, isViewer: true },
      render: run => <ChatMessage id={entry.clientTxnId} run={run} sender="me" live name={{ ...meName(), onClick: () => actions.open(viewer.participantId) }}
        pending={entry.phase === 'pending'} failed={isUnresolved(entry.phase)} pop={popIds.has(entry.clientTxnId)} onPopEnd={() => dropPop(entry.clientTxnId)}
        className="timeline__row timeline__row--pending"
        quote={quoteNode(entry.content.kind === 'text' && entry.content.inReplyTo ? quoteFor(entry.content.inReplyTo, entry.content.inReplyTo) : null, actions.reply)}
        retry={isUnresolved(entry.phase) ? <button type="button" className="kh-ib sm kh-retry" aria-label={retryLabel}
          data-tip={retryLabel} disabled={sendBlocked} onClick={() => void handleRetry(entry)}><RestoreIcon /></button> : null}>
        {renderMessageContent(entry.content, renderOptions)}
      </ChatMessage>,
    });
  }
  const renderById = new Map(entries.flatMap(entry => entry.type === 'message' ? [[entry.key, entry.render] as const] : []));
  const thread = groupImageTiles(entries);
  const runs = computeRuns(thread.map(entry => entry.type === 'message' ? entry.run : { kind: 'break' as const }));
  const receiptAt = lastIndexOf(thread, entry => entry.type === 'message' && entry.receipt !== undefined);

  return (
    <section className="timeline" aria-label="Conversation"
      // Desktop: images dropped anywhere on the conversation, timeline or composer, are attached like picked ones.
      onDragOver={event => { if (media && canCompose && event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
      onDrop={event => {
        if (!media || !canCompose || !event.dataTransfer.types.includes('Files')) return;
        event.preventDefault(); // or the browser opens the file in place of the app
        if (!uploading) void attach([...event.dataTransfer.files]);
      }}
      onKeyDown={event => {
      if (event.key !== 'Escape' || !focus || event.defaultPrevented) return;
      event.preventDefault();
      closeFocus();
    }}>
      {data.phase === 'unavailable' ? (
        <div className="kh-state-c timeline__state" role="alert">
          <b>Conversation history is unavailable right now.</b>
          <button type="button" className="kh-btn" onClick={() => void controller.loadOlder()}>Retry</button>
        </div>
      ) : null}
      {data.phase === 'loading' || catchingUp ? <LoadingSpinner overlay /> : null}
      {data.membership === 'revoked' || data.membership === 'left' ? (
        <div className="kh-state-c timeline__state timeline__status--membership" role="alert">
          <UserXIcon /><b>You no longer have access to this conversation.</b>
        </div>
      ) : null}
      {evidence && (data.items.length > 0 || evidenceView.units.length > 0) ? (
        <>
          <EvidenceAccess status={evidenceView.status} onRetry={() => void evidence.refresh()} />
          <EvidenceAnnouncer text={evidenceView.announcement?.text ?? null} />
        </>
      ) : null}
      {waitingForViewer.length > 0 ? <button type="button" className="kh-approval-bar" onClick={() => showEvent(waitingForViewer[0]!.request)}>
        {waitingForViewer.length} approval{waitingForViewer.length === 1 ? '' : 's'} waiting
      </button> : null}
      <div className="timeline__viewport">
        {isLoadingOlder && data.nextCursor !== null ? <div className="timeline__history-loading">
          <LoadingSpinner label="Loading earlier messages" />
        </div> : data.phase === 'partial' ? <div className="timeline__history-loading">
          {/* Shown only after the controller's quiet retries all failed. */}
          <button type="button" className="kh-btn" aria-label="Retry loading earlier messages" onClick={() => void controller.loadOlder()}>
            Earlier messages did not load. Retry
          </button>
        </div> : null}
        <ol
          className="timeline__list kh-thread"
          ref={listRef}
          aria-label="Messages"
          onScroll={event => {
            const el = event.currentTarget;
            const distance = distanceFromEnd(el);
            const pinned = pinAfterScroll('atLatest' in readerRef.current,
              { previousTop: previousScrollTopRef.current, top: el.scrollTop, distanceFromEnd: distance });
            previousScrollTopRef.current = el.scrollTop;
            if (distance < 2) glideHeightRef.current = null;
            if (pinned) {
              readerRef.current = { atLatest: true };
              setAtLatest(true);
            } else {
              glideHeightRef.current = null;
              readHere(el);
              if (el.scrollTop < prefetchDistancePx(el.clientHeight)) void handleLoadOlder();
            }
          }}
          onScrollEnd={() => { glideHeightRef.current = null; }}
        >
          {rows.length === 0 && visiblePending.length === 0 && data.phase === 'ready' ? (unreadableActivity
            ? <li className="kh-empty">Messages in this channel are unavailable on this device.</li>
            : <li className="kh-empty"><b>No messages yet</b>
              {onInvite ? <button type="button" className="kh-btn pri" onClick={onInvite}>Invite</button> : null}</li>) : null}
          {thread.map((entry, index) => {
            const receipt = index === receiptAt && entry.type === 'message' && entry.receipt ? receiptFor(entry.receipt) : null;
            return <Fragment key={entry.key}>
              {entry.type === 'message' ? entry.render(runs[index]!, false,
                entry.tiles) : entry.node}
              {receipt ? <li className={`kh-rcpt${receipt.failed ? ' kh-fail' : ''}`} role="status">{receipt.text}</li> : null}
            </Fragment>;
          })}
        </ol>
        {focus ? <div className="kh-focus" data-mode={focus.mode}>
          <button type="button" className="kh-focus__scrim" tabIndex={-1} aria-label={focus.mode === 'menu' ? 'Close menu' : 'Cancel reply'}
            onClick={closeFocus} />
          {focus.mode === 'reply' ? <p className="kh-focus__title">
            <span>Reply</span>
            <button type="button" className="kh-ib sm" aria-label="Cancel reply" onClick={closeFocus}>×</button>
          </p> : null}
          <ol className="kh-thread kh-focus__chain" aria-label={focus.mode === 'menu' ? 'Selected message' : 'Reply thread'}>
            {(focus.mode === 'menu' ? [focus.eventId] : replies.thread(focus.eventId)).map(id => {
              const render = renderById.get(id);
              return render ? <Fragment key={id}>{render(SOLO_RUN, true)}</Fragment> : null;
            })}
          </ol>
          {focus.mode === 'menu' ? <div className="kh-focus__menu" role="menu" aria-label="Message actions" onKeyDown={onMenuKeyDown}>
            <button type="button" role="menuitem" autoFocus onClick={() => setFocus({ mode: 'reply', eventId: focus.eventId })}>Reply</button>
            {focusImage && loadedImage(focusImage) ? <button type="button" role="menuitem" onClick={() => {
              // Synchronous from the tap, so iOS keeps the activation the share sheet needs.
              saveImage(loadedImage(focusImage)!, focusImage.name);
              closeFocus();
            }}>Save Image</button> : null}
            {!focusImage || focusTarget?.content.body !== focusImage.name ? <button type="button" role="menuitem" onClick={() => {
              if (focusTarget) void navigator.clipboard?.writeText(focusTarget.content.body).catch(() => undefined);
              closeFocus();
            }}>Copy</button> : null}
          </div> : null}
        </div> : null}
        <div className="timeline__jump" aria-live="polite">
          {!atLatest && data.newMessageCount > 0 ? (
            <button type="button" className="timeline__jump-latest" onClick={jumpToLatest}>
              {data.newMessageCount} new message{data.newMessageCount === 1 ? '' : 's'}
            </button>
          ) : null}
          {!atLatest ? <button type="button" className="timeline__jump-arrow" aria-label="Jump to latest" onClick={jumpToLatest}>
            <ChevronDownIcon />
          </button> : null}
        </div>
      </div>
      <TypingLine typing={typing} roomId={roomId} />
      <TimelineComposer composerRef={composerRef} roomId={roomId} typing={typing} onSend={(draft, clearDraft) => void handleSend(draft, clearDraft)}
        // While an image uploads the draft is locked: it is the caption being sent.
        disabled={!canCompose || uploading} sendDisabled={anySendUnresolved || sendBlocked || uploading} mentionTargets={chipTargets}
        {...(media ? { onAttach: (files: readonly File[]) => void attach(files), attachments: attachments.map(item => ({ url: item.url, name: item.image.name })),
          onRemoveAttachment: (index: number) => { setAttachments(current => current.filter((_, at) => at !== index)); setAttachError(null); }, attachError } : {})}
        {...(sendBlocked ? { sendDescriptionId: 'timeline-send-blocked' } : {})} />
      {sendBlocked ? <p id="timeline-send-blocked" className="timeline__status" role="status">{sendBlockedReason}</p> : null}
    </section>
  );
}

/** The messages one send makes. One image carries the caption; several go as one message each, iOS-style, with the caption after them. */
export function draftContents(body: string, images: readonly ImageRef[], inReplyTo?: EventId): MessageContent[] {
  const reply = inReplyTo ? { inReplyTo } : {};
  return [
    ...images.map(image => ({ v: 1 as const, kind: 'text' as const, body: images.length === 1 && body ? body : image.name, image, ...reply })),
    ...(body && images.length !== 1 ? [{ v: 1 as const, kind: 'text' as const, body, ...reply }] : []),
  ];
}

/** iOS Messages: consecutive captionless images from one sender share one row, laid out as a grid. */
function groupImageTiles(entries: readonly ThreadEntry[]): ThreadEntry[] {
  const out: ThreadEntry[] = [];
  for (const entry of entries) {
    const previous = out.at(-1);
    if (entry.type === 'message' && entry.tile && previous?.type === 'message' && previous.tiles
      && previous.run.kind === 'message' && entry.run.kind === 'message' && previous.run.participantId === entry.run.participantId) {
      out[out.length - 1] = { ...previous, tiles: [...previous.tiles, entry.tile], ...(entry.receipt ? { receipt: entry.receipt } : {}) };
    } else out.push(entry.type === 'message' && entry.tile ? { ...entry, tiles: [entry.tile] } : entry);
  }
  return out;
}

/** `Alice is typing…`, `Alice and Bob are typing…`, `Alice, Bob and Cy are typing…`. */
export function typingLabel(names: readonly string[]): string {
  return names.length === 1 ? `${names[0]} is typing…` : `${names.slice(0, -1).join(', ')} and ${names.at(-1)} are typing…`;
}
