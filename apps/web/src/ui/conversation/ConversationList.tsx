// The conversation list pane (RECREATION-SPEC §4.1, states §13.4). It renders
// inside `KhalaApp`'s `.kh-list` column, below the brand row.

import type { ReactNode } from 'react';
import { Avatar } from '../khala/Avatar';
import { clockLabel, type TimeOptions } from '../khala/format-time';
import { ArchiveIcon, SearchIcon } from '../khala/icons';
import { harnessLogo, humanInitials, initials, ownerInitials, useParticipantHue } from '../khala/identity';

export type ConversationMember = Readonly<{
  id: string; kind: 'human' | 'agent'; displayName: string; ownerId?: string;
  /** An agent's harness, when known: the avatar shows its logo (§4.1). */
  harness?: string;
  /** A human's chosen initials. */
  initials?: string | null;
  /** An agent's owner's chosen initials. */
  ownerInitials?: string | null;
}>;

export type ConversationSummary = Readonly<{
  id: string;
  title: string;
  preview: string | null;
  timestamp: string | null;
  unreadCount: number | null;
  /** Loaded approval requests that wait for the viewer's answer. */
  approvalsWaiting?: number;
  /** Joined members other than the viewer, in member order. */
  members?: readonly ConversationMember[];
  /** Who sent the latest message: a human's first name or an agent's label. */
  lastSender?: Readonly<{ label: string; isViewer: boolean }>;
  /** The viewer archived it: hidden from the index, listed in Settings > Archived channels. */
  archived?: boolean;
}>;

const AGENT_OWNER_SEPARATOR = ' · ';

function MemberAvatar({ member, members, viewerOwnerId, viewerInitials }: Readonly<{
  member: ConversationMember; members: readonly ConversationMember[]; viewerOwnerId: string | undefined; viewerInitials: string | null;
}>) {
  const hue = useParticipantHue();
  if (member.kind === 'human') {
    return <Avatar static kind="human" label={member.displayName} initials={humanInitials(member.displayName, member.initials)}
      hue={hue({ kind: 'human', ownerId: member.ownerId ?? member.id, participantId: member.id })} />;
  }
  // C4 display name: `<label> · <ownerFirstName>`.
  const [label = member.displayName, owner = ''] = member.displayName.split(AGENT_OWNER_SEPARATOR);
  const humans = members.filter(other => other.kind === 'human');
  // Own-agent badges use the agent name until the viewer chooses initials.
  const viewerOwned = viewerOwnerId !== undefined && member.ownerId === viewerOwnerId;
  // An agent wears its owner's colour.
  const ownerHue = hue({ kind: 'human', ownerId: member.ownerId ?? owner, isViewer: viewerOwned });
  return <Avatar static kind="agent" label={label} initials={initials(label)} logo={member.harness ? harnessLogo(member.harness) : null}
    hue={ownerHue} ownerHue={ownerHue}
    ownerInitials={viewerOwned ? viewerInitials ?? initials(label) : ownerInitials({ ownerId: member.ownerId, label: owner, chosen: member.ownerInitials }, humans)} />;
}

function previewText(item: ConversationSummary): string {
  if (item.preview === null) return item.timestamp ? 'Message unavailable on this device' : 'No messages yet';
  if (!item.lastSender) return item.preview;
  return `${item.lastSender.isViewer ? 'You' : item.lastSender.label}: ${item.preview}`;
}


function SkeletonRow() {
  return <div className="kh-cv kh-cv-skel" aria-hidden="true">
    <span className="kh-cv-av" />
    <span className="kh-cv-t"><span /><span /></span>
  </div>;
}

export function ConversationList({ conversations, selectedId, query, onQueryChange, onSelect, status, emptyLabel = 'No channels yet.', action, showSearch = true, timeOptions = {}, viewerOwnerId, viewerInitials = null, onArchive, onOpenArchived, onLinkDevice, deviceLinked = null }: Readonly<{
  conversations: readonly ConversationSummary[];
  selectedId?: string | null;
  query: string;
  onQueryChange(value: string): void;
  onSelect(id: string): void;
  status?: 'loading' | 'ready' | 'error';
  emptyLabel?: string;
  action?: ReactNode;
  showSearch?: boolean;
  /** Fixtures and tests pass UTC; the product uses the viewer's local time. */
  timeOptions?: TimeOptions;
  /** Marks the viewer's own agents among the members. */
  viewerOwnerId?: string;
  /** The viewer's chosen initials, on their own agents' owner badges; agent initials without them. */
  viewerInitials?: string | null;
  /** Adds a swipe (touch) or hover/focus (pointer, keyboard) Archive action to each row. */
  onArchive?(id: string): void;
  /** Opens Settings > Archived channels from the bottom row shown while an archived channel is unread. */
  onOpenArchived?(): void;
  /** Starts linking the viewer's devices from the bottom of the channels pane. */
  onLinkDevice?(): void;
  /** Null while unknown. */
  deviceLinked?: boolean | null;
}>) {
  const needle = query.toLocaleLowerCase();
  const active = conversations.filter(item => !item.archived);
  const visible = active.filter(item => `${item.title} ${item.preview ?? ''}`.toLocaleLowerCase().includes(needle));
  const unread = active.reduce((count, item) => count + (item.unreadCount ?? 0), 0);
  const archivedUnread = conversations.some(item => item.archived && item.unreadCount);
  // Loading keeps the loaded layout: shimmer stands in for the title, count and search.
  if (status === 'loading') return <>
    <div className="kh-list-head"><b className="kh-skel" aria-hidden="true">Channels</b><span className="kh-skel" aria-hidden="true">{/* figure spaces size it like "52 unread" */}{'\u2007'.repeat(9)}</span>{action}</div>
    <div className="kh-search kh-skel" aria-hidden="true" />
    <div className="kh-convos"><SkeletonRow /><SkeletonRow /><SkeletonRow /><span className="sr-only" role="status">Loading channels…</span></div>
  </>;
  return <>
    <div className="kh-list-head"><b>Channels</b><span>{unread} unread</span>{action}</div>
    {showSearch ? <label className="kh-search"><SearchIcon />
      <input type="search" value={query} onChange={event => onQueryChange(event.target.value)} placeholder="Search" aria-label="Search channels" />
    </label> : null}
    <div className="kh-convos">
      {status === 'error' ? <div className="kh-cv-empty" role="alert">Channels are unavailable. Try reloading.</div> : null}
      {status === 'ready' && visible.length === 0 ? <div className="kh-cv-empty" role="status">{active.length > 0 && query ? 'No channels match.' : emptyLabel}</div> : null}
      {visible.map(item => {
        const preview = previewText(item);
        const time = item.timestamp ? clockLabel(new Date(item.timestamp), timeOptions) : null;
        const members = (item.members ?? []).slice(0, 2);
        const approval = item.approvalsWaiting ? `${item.approvalsWaiting} approval${item.approvalsWaiting === 1 ? '' : 's'} waiting` : null;
        const label = [item.title, approval, preview, time, item.unreadCount ? `${item.unreadCount} unread` : null].filter(Boolean).join(', ');
        const row = <button key={item.id} type="button" className={`kh-cv${selectedId === item.id ? ' is-active' : ''}${item.unreadCount ? ' unread' : ''}`}
          data-kh-convo={item.id} aria-label={label} aria-current={selectedId === item.id ? 'page' : undefined} onClick={() => onSelect(item.id)}>
          <span className="kh-cv-av" aria-hidden="true">
            {members.length ? members.map(member => <MemberAvatar key={member.id} member={member} members={item.members ?? []} viewerOwnerId={viewerOwnerId} viewerInitials={viewerInitials} />) : <Avatar kind="generic" />}
            {item.unreadCount ? <span className="kh-cv-unread" /> : null}
          </span>
          <span className="kh-cv-t">
            <span><b dir="auto">{item.title}</b>{item.timestamp ? <time dateTime={item.timestamp}>{time}</time> : null}</span>
            {approval ? <span className="kh-cv-approval">{approval}</span> : null}
            <span className="kh-cv-pv" dir="auto">{preview}</span>
          </span>
        </button>;
        return onArchive ? <div key={item.id} className="kh-cv-row">
          {row}
          <button type="button" className="kh-cv-archive" aria-label={`Archive ${item.title}`} title="Archive" onClick={() => onArchive(item.id)}>
            <ArchiveIcon /><span>Archive</span>
          </button>
        </div> : row;
      })}
      {archivedUnread && onOpenArchived ? <button type="button" className="kh-cv unread kh-cv-archived" aria-label="Archived channels, new messages" onClick={onOpenArchived}>
        <span className="kh-cv-av" aria-hidden="true"><span className="kh-av kh-cv-archived-icon"><ArchiveIcon /></span><span className="kh-cv-unread" /></span>
        <span className="kh-cv-t"><span><b>Archived channels</b></span><span className="kh-cv-pv">New messages</span></span>
      </button> : null}
    </div>
    {onLinkDevice ? <div className="kh-list-foot"><button type="button" className="kh-link-device" onClick={onLinkDevice}>{deviceLinked === false ? 'Link this device' : 'Link another device'}</button></div> : null}
  </>;
}
