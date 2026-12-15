// The roster disclosure (RECREATION-SPEC §6, M1 form per §22) and the
// rename section the agent detail pane shows for the viewer's own agents.

import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { harnessInfo } from '@khala/contracts/m1/harness';
import { IDLE_MUTE_CHOICES, type IdleMuteMinutes, type ListeningMode } from '@khala/contracts/m1/listening-mode';
import type { ParticipantId } from '@khala/contracts/messaging/ids';
import { AGENT_NAME_MAX, checkName, type NameError } from '@khala/contracts/m1/names';
import { Avatar } from '../../ui/khala/Avatar';
import { colorSwatch } from '../../ui/khala/human-colors';
import { harnessDisplayName, harnessLogo, initials } from '../../ui/khala/identity';
import { AgentIcon, CheckIcon, PaletteIcon, PencilIcon, TrashIcon, XIcon } from '../../ui/khala/icons';
import { MODE_COPY, ModeIcon, modeTip } from '../../ui/khala/ModeIcon';
import { Popover } from '../../ui/khala/Popover';
import { Segmented } from '../../ui/khala/Segmented';
import type { AgentMember, ChannelMembers, HumanMember } from './members';
import { ownerOfLabel } from './roster-model';

export type RenameAgentResult = { kind: 'ok'; name: string } | {
  kind: 'error';
  code: 'invalid_name' | 'name_taken' | 'not_owner' | 'not_found' | 'signed_out' | 'unavailable';
  reason?: NameError;
};
export type RenameAgentHandler = (participantId: ParticipantId, name: string, signal?: AbortSignal) => Promise<RenameAgentResult>;

const NAME_ERRORS: Record<NameError, string> = {
  too_short: 'At least 2 characters.',
  too_long: 'At most 40 characters.',
  invalid_characters: 'Use letters, numbers, . _ or -, starting and ending with a letter or number.',
  reserved: 'Choose a name that does not imply an official role.',
};

function renameError(result: Extract<RenameAgentResult, { kind: 'error' }>): string {
  if (result.code === 'invalid_name' && result.reason) return NAME_ERRORS[result.reason];
  if (result.code === 'name_taken') return 'That name is taken.';
  if (result.code === 'not_owner') return 'You can only rename your own agents.';
  return 'Couldn’t rename. Try again.';
}

/**
 * Checks `draft` with the shared handle rules and, if it is a new valid name,
 * renames. Returns the name the server stored, or the message to show.
 */
export async function submitRename(participantId: ParticipantId, currentName: string, draft: string,
  renameAgent: RenameAgentHandler, signal?: AbortSignal): Promise<{ kind: 'ok'; name: string } | { kind: 'error'; message: string }> {
  const checked = checkName(draft, 'agent');
  if (!checked.ok) return { kind: 'error', message: NAME_ERRORS[checked.error] };
  if (checked.name === currentName) return { kind: 'error', message: 'This agent already has that name.' };
  try {
    const result = await renameAgent(participantId, checked.name, signal);
    return result.kind === 'ok' ? result : { kind: 'error', message: renameError(result) };
  } catch {
    return { kind: 'error', message: 'Couldn’t rename. Try again.' };
  }
}

/** Renames one of the viewer's agents everywhere, through the global rename API. */
export function RenameAgent({ participantId, name, renameAgent, autoFocus = false }: Readonly<{
  participantId: ParticipantId;
  name: string;
  renameAgent: RenameAgentHandler;
  autoFocus?: boolean;
}>) {
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(name);
  // The pane is laid out a render after it mounts, so focus on the next frame rather than with `autoFocus`.
  useEffect(() => {
    if (!autoFocus) return undefined;
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [autoFocus]);
  const errorId = useId();
  const inputId = useId();
  const [status, setStatus] = useState('');
  const [sending, setSending] = useState(false);
  // Aborts an in-flight rename when the pane closes or switches participant.
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const checked = checkName(draft, 'agent');
  const message = checked.ok ? status : NAME_ERRORS[checked.error];

  async function submit(): Promise<void> {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setSending(true);
    setStatus('');
    const result = await submitRename(participantId, name, draft, renameAgent, controller.signal);
    if (controller.signal.aborted) return;
    setSending(false);
    // The server's name wins over what was typed.
    if (result.kind === 'ok') setDraft(result.name);
    else setStatus(result.message);
  }
  return <form className="kh-d-rename" noValidate onSubmit={event => { event.preventDefault(); if (checked.ok && !sending) void submit(); }}>
    <label className="kh-d-lbl" htmlFor={inputId}>Name</label>
    <div className="kh-row2">
      <input id={inputId} className="kh-txt" aria-label={`Name for ${name}`} aria-describedby={message ? errorId : undefined}
        aria-invalid={checked.ok ? undefined : true} value={draft}
        onChange={event => { setDraft(event.target.value); setStatus(''); }} maxLength={AGENT_NAME_MAX} autoCapitalize="none" autoComplete="off"
        spellCheck={false} ref={input} />
      <button type="submit" className="kh-ib ok" aria-label="Rename" title="Rename" disabled={!checked.ok || sending}><CheckIcon /></button>
    </div>
    {message ? <p className="kh-d-rename-err" id={errorId} role="alert">{message}</p> : null}
  </form>;
}

/** Static or interactive avatar for a member. */
export function MemberAvatar({ member, interactive = false, onClick, showStatus = false }: Readonly<{
  member: HumanMember | AgentMember;
  interactive?: boolean;
  /** The roster row's connection dot (§6.1); other avatars omit it. */
  showStatus?: boolean;
  onClick?: () => void;
}>) {
  const shared = interactive ? { onClick: () => onClick?.() } : { static: true as const };
  if (member.kind === 'human') {
    return <Avatar kind="human" label={member.name} hue={member.hue} initials={member.initials}
      swatch={colorSwatch(member.color)} {...shared} />;
  }
  return <Avatar kind="agent" label={agentLabel(member)} hue={member.hue} ownerHue={member.ownerHue} ownerSwatch={colorSwatch(member.ownerColor)}
    swatch={colorSwatch(member.color)}
    ownerInitials={member.ownerInitials} logo={member.harness ? harnessLogo(member.harness) : null}
    initials={initials(member.name)} status={showStatus ? statusDot(member.agent) : undefined} offline={stoppedTip(member.agent)} {...shared} />;
}

function statusDot(agent: AgentMember['agent']): 'on' | 'off' | 'away' | undefined {
  return agent.connection === 'connected' ? 'on' : agent.connection === 'offline' ? agentLiveness(agent)!.state === 'away' ? 'away' : 'off' : undefined;
}

/** The tooltip for a not-running agent, which greys it; `undefined` otherwise. */
export function stoppedTip(agent: AgentMember['agent'], now = Date.now()): string | undefined {
  const liveness = agentLiveness(agent, now);
  return liveness?.state === 'stopped' ? liveness.text : undefined;
}

/**
 * An offline agent is `away` when it said why (a usage limit: still running) and `stopped` otherwise
 * (a clean exit or a hard kill, even one that happened while away),
 * with how long ago it was last alive. `null` while connected or unknown.
 */
export function agentLiveness(agent: AgentMember['agent'], now = Date.now()): { state: 'away' | 'stopped'; text: string } | null {
  if (agent.connection !== 'offline') return null;
  const minutes = agent.awaySince === undefined ? null : Math.max(0, Math.floor((now - agent.awaySince) / 60_000));
  const span = minutes === null ? null : minutes < 60 ? `${minutes}m` : minutes < 48 * 60 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
  if (agent.awayReason) return { state: 'away', text: `Away — ${agent.awayReason}${span ? ` · ${span}` : ''}` };
  return { state: 'stopped', text: `Not running${span ? ` — last seen ${span} ago` : ''}` };
}

/** `Claude`, or `Claude #a1b2` when another owner has an agent with the same name. */
export function agentLabel(agent: AgentMember): string {
  return agent.idBadge === null ? agent.name : `${agent.name} ${agent.idBadge}`;
}

/** `<b>{label}{.kh-id}</b>` */
export function AgentName({ agent }: Readonly<{ agent: AgentMember }>) {
  return <b>{agent.name}{agent.idBadge === null ? null
    : <span className="kh-id" style={{ '--h': agent.hue } as CSSProperties}>{agent.idBadge}</span>}</b>;
}

export const harnessName = (agent: AgentMember) => agent.harness ? harnessDisplayName(agent.harness) : 'Agent';

export const CLOUD_TIP = "Cloud agent: messages it reads leave Khala's end-to-end encryption and are kept by the provider.";

/** `locked`, when given, sets or clears the owner's mode lock (the agent's set_mode then refuses);
 * `idleMuteMin` sets the listener timeout. */
export type SetModeHandler = (participantId: string, mode: ListeningMode, locked?: boolean, idleMuteMin?: IdleMuteMinutes) => Promise<'sent' | 'failed'>;

const TIMEOUTS = IDLE_MUTE_CHOICES.map(minutes => ({ value: String(minutes),
  label: minutes === 0 ? 'Off' : minutes < 60 ? `${minutes}m` : `${minutes / 60}h` }));

/** The agent detail pane's listener timeout: no human message for this long mutes the agent, to save tokens. */
export function ListenerTimeout({ agent, value, onChange }: Readonly<{
  agent: AgentMember;
  value: IdleMuteMinutes;
  onChange(minutes: IdleMuteMinutes): Promise<'sent' | 'failed'>;
}>) {
  const [pending, setPending] = useState<IdleMuteMinutes | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => { if (pending === value) setPending(null); }, [pending, value]);
  async function choose(minutes: IdleMuteMinutes): Promise<void> {
    setPending(minutes);
    setFailed(false);
    if (await onChange(minutes).catch(() => 'failed' as const) === 'sent') return;
    setPending(null);
    setFailed(true);
  }
  return <>
    <span className="kh-d-lbl" aria-hidden="true">Timeout</span>
    <Segmented label={`Listener timeout for ${agentLabel(agent)}`} value={String(pending ?? value)} options={TIMEOUTS}
      onChange={next => void choose(Number(next) as IdleMuteMinutes)} />
    {failed ? <p className="kh-d-rename-err" role="alert">Not saved</p> : null}
  </>;
}

/** How long a requested mode stays selected before an unconfirmed request reverts. */
export const MODE_CONFIRM_MS = 15_000;

const MODES = MODE_COPY.map(([value]) => ({ value, label: <ModeIcon mode={value} />, tip: modeTip(value) }));

/**
 * An owned agent's row with the live mode control. A chosen mode shows as
 * selected until the agent's member state reports it, or reverts after
 * `MODE_CONFIRM_MS`.
 */
function ModeControl({ agent, mode, locked, onSetMode, rename, children }: Readonly<{
  agent: AgentMember;
  mode: ListeningMode;
  /** The owner's mode lock; undefined hides the Lock mode toggle. */
  locked: boolean | undefined;
  onSetMode: SetModeHandler;
  /** The row's Rename button, placed before the mode control. */
  rename: ReactNode;
  /** The row's opener button. */
  children: ReactNode;
}>) {
  const label = agentLabel(agent);
  const anchor = useRef<HTMLButtonElement>(null);
  const activeItem = useRef<HTMLButtonElement>(null);
  const request = useRef(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pending, setPending] = useState<ListeningMode | null>(null);
  const [statusKind, setStatus] = useState<'waiting' | 'offline' | 'failed' | null>(null);
  const status = statusKind === 'waiting' ? `Waiting for ${label} to switch…`
    : statusKind === 'offline' ? `${label} didn't confirm. It may be offline.`
    : statusKind === 'failed' ? `Couldn't send the mode change to ${label}. Try again.` : '';
  const shown = pending ?? mode;
  const lockTip = locked ? ' · Locked' : '';

  useEffect(() => {
    if (pending === null || mode !== pending) return;
    setPending(null);
    setStatus(null);
  }, [mode, pending]);
  useEffect(() => {
    if (pending === null) return undefined;
    const timer = setTimeout(() => {
      request.current += 1;
      setPending(null);
      setStatus('offline');
    }, MODE_CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [pending]);
  useEffect(() => {
    if (menuOpen) activeItem.current?.focus();
  }, [menuOpen]);

  function moveFocus(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"], [role="menuitemcheckbox"]')];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    items[(at + step + items.length) % items.length]?.focus();
  }

  async function choose(next: ListeningMode): Promise<void> {
    setMenuOpen(false);
    // The displayed member state may still be the SDK's stale reload cache.
    // An explicit selection must send even when it matches that display.
    const id = ++request.current;
    setPending(next);
    setStatus('waiting');
    const result = await onSetMode(agent.participantId, next).catch(() => 'failed' as const);
    if (result === 'sent' || id !== request.current) return;
    setPending(null);
    setStatus('failed');
  }

  async function toggleLock(): Promise<void> {
    setMenuOpen(false);
    anchor.current?.focus();
    const result = await onSetMode(agent.participantId, shown, !locked).catch(() => 'failed' as const);
    setStatus(result === 'sent' ? null : 'failed');
  }

  /** A menu pick closes the menu and returns focus to the trigger, as Escape does. */
  function chooseFromMenu(next: ListeningMode): void {
    anchor.current?.focus();
    void choose(next);
  }

  return <>
    <div className="kh-rrow">{children}<span className="kh-racts">
      {rename}
      <Segmented icon label={`Listening mode for ${label}`} value={shown} options={MODES} onChange={value => void choose(value)} />
      <button ref={anchor} type="button" className="kh-ib sm kh-mode-btn" data-tip={modeTip(shown) + lockTip} aria-haspopup="menu"
        aria-expanded={menuOpen} aria-label={`Listening mode for ${label}: ${modeTip(shown)}${lockTip}`}
        onClick={() => setMenuOpen(open => !open)}><ModeIcon mode={shown} /></button>
      <Popover anchor={anchor} open={menuOpen} menu onClose={() => setMenuOpen(false)}>
        <div role="menu" aria-label={`Listening mode for ${label}`} onKeyDown={moveFocus}>
          {MODE_COPY.map(([value, name, desc]) => <button key={value} ref={value === shown ? activeItem : undefined} type="button"
            role="menuitemradio" aria-checked={value === shown} className={`kh-mi${value === shown ? ' on' : ''}`}
            data-v={value} onClick={() => chooseFromMenu(value)}><ModeIcon mode={value} />{name}<em>{desc}</em></button>)}
          {locked === undefined ? null : <button type="button" role="menuitemcheckbox" aria-checked={locked} className={`kh-mi${locked ? ' on' : ''}`}
            onClick={() => void toggleLock()}>Lock mode<em>{label} can't change its own mode</em></button>}
        </div>
      </Popover>
    </span></div>
    <p className="kh-roster-status kh-mode-status" role="status" hidden={!status}>{status}</p>
  </>;
}

function AgentRow({ agent, mode, locked, onOpen, onRename, onSetMode }: Readonly<{
  agent: AgentMember;
  mode: ListeningMode;
  locked: boolean | undefined;
  onOpen(participantId: string): void;
  onRename?: ((participantId: string) => void) | undefined;
  onSetMode?: SetModeHandler | undefined;
}>) {
  const capabilities = agent.harness ? harnessInfo(agent.harness) : null;
  const asyncOnly = capabilities !== null && !capabilities.steer && !capabilities.sync;
  // Generic-tier clients cannot apply mode changes, even if member state is stale.
  const shownMode = asyncOnly && mode !== 'mute' ? 'async' : mode;
  const fixedModeTip = asyncOnly ? 'This client has no hooks or wake.' : undefined;
  const label = agentLabel(agent);
  const liveness = agentLiveness(agent.agent);
  const cloudTipId = useId();
  const cloud = capabilities?.cloud === true;
  const opener = <button type="button" className={`kh-rai${liveness?.state === 'stopped' ? ' kh-off' : ''}`} data-kh-agent={agent.participantId}
    {...(liveness ? { title: liveness.text } : {})} {...(cloud ? { 'aria-describedby': cloudTipId } : {})} onClick={() => onOpen(agent.participantId)}>
    <MemberAvatar member={agent} showStatus /><span><AgentName agent={agent} /><em>{harnessName(agent)}{cloud ? <>
      {/* The space keeps "ChatGPT CLOUD" two words in the button's accessible name. */}{' '}<span className="kh-owner-tag" data-tip={CLOUD_TIP}>CLOUD</span><span id={cloudTipId} hidden>{CLOUD_TIP}</span>
    </> : null}{liveness ? ` · ${liveness.text}` : null}</em></span>
  </button>;
  const rename = agent.isViewerOwned && onRename ? <button type="button" className="kh-ib sm kh-rename-btn" aria-label={`Rename ${label}`}
    data-tip="Rename" onClick={() => onRename(agent.participantId)}><PencilIcon /></button> : null;
  if (agent.isViewerOwned && onSetMode && !asyncOnly) {
    return <ModeControl agent={agent} mode={shownMode} locked={locked} onSetMode={onSetMode} rename={rename}>{opener}</ModeControl>;
  }
  return <div className="kh-rrow">
    {opener}
    <span className="kh-racts">{agent.isViewerOwned ? <>
      {rename}
      {/* Async-only clients and rows without a mode port have fixed controls. */}
      <Segmented icon locked {...(fixedModeTip ? { title: fixedModeTip } : {})} label={`Listening mode for ${label}`} value={shownMode} options={MODES} />
      <button type="button" className="kh-ib sm kh-mode-btn" disabled data-tip={fixedModeTip ?? modeTip(shownMode)}
        aria-label={`Listening mode for ${label}: ${modeTip(shownMode)}`}><ModeIcon mode={shownMode} /></button>
    </> : <span className="kh-mode-ro" role="img" data-tip={modeTip(shownMode)} aria-label={modeTip(shownMode)}><ModeIcon mode={shownMode} /></span>}</span>
  </div>;
}

/** A viewer-row button that opens `render` in a popover: Add agent, Colours. */
function RowPopover({ label, icon, render }: Readonly<{ label: string; icon: ReactNode; render: () => ReactNode }>) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return <span className="kh-racts">
    <button ref={anchor} type="button" className="kh-ib sm" data-tip={label} aria-label={label} aria-expanded={open}
      onClick={() => setOpen(current => !current)}>{icon}</button>
    <Popover anchor={anchor} open={open} onClose={() => setOpen(false)}>{render()}</Popover>
  </span>;
}

export type RemoveHumanHandler = (ownerId: string) => Promise<'removed' | 'failed'>;

function RemoveHuman({ human, agents, remove }: Readonly<{ human: HumanMember; agents: readonly AgentMember[]; remove: RemoveHumanHandler }>) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState('');
  async function confirm() {
    if (inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setError('');
    const result = await remove(human.ownerId).catch(() => 'failed' as const);
    inFlight.current = false;
    setSending(false);
    if (result === 'removed') setOpen(false);
    else setError('Couldn’t remove. Try again.');
  }
  return <span className="kh-racts">
    <button type="button" ref={anchor} className="kh-ib sm" aria-label={`Remove ${human.name}`} aria-haspopup="dialog" aria-expanded={open}
      onClick={() => { setError(''); setOpen(current => !current); }}><XIcon /></button>
    {open ? <Popover anchor={anchor} open={open} onClose={() => setOpen(false)}>
      <div role="dialog" aria-label={`Remove ${human.name}`}>
        <p>Remove {human.name} and their agents from this channel?</p>
        {agents.length ? <p className="kh-remove-agents">Also removes {agents.map(agentLabel).join(', ')}</p> : null}
        {error ? <p role="alert">{error}</p> : null}
        <div className="kh-row2"><button type="button" className="kh-btn danger" disabled={sending} onClick={() => void confirm()}>{sending ? 'Removing…' : 'Remove'}</button>
          <button type="button" className="kh-btn" onClick={() => { setOpen(false); anchor.current?.focus(); }}>Cancel</button></div>
      </div>
    </Popover> : null}
  </span>;
}

export type RemoveAgentHandler = (participantId: string) => Promise<'removed' | 'failed'>;

/** The agent detail pane's Remove from channel action, behind a confirm (#1396). */
export function RemoveAgent({ agent, remove }: Readonly<{ agent: AgentMember; remove: RemoveAgentHandler }>) {
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const label = agentLabel(agent);
  async function confirm() {
    if (sending) return;
    setSending(true);
    setError('');
    const result = await remove(agent.participantId).catch(() => 'failed' as const);
    setSending(false);
    // On success the agent leaves the roster and the pane closes.
    if (result !== 'removed') setError('Remove failed');
  }
  if (!confirming) return <button type="button" className="kh-ib no" aria-label="Remove from channel" title="Remove from channel"
    onClick={() => setConfirming(true)}><TrashIcon /></button>;
  return <span className="kh-d-confirm" role="group" aria-label={`Remove ${label}`}>
    <button type="button" className="kh-ib danger" aria-label="Remove" title="Remove" disabled={sending} onClick={() => void confirm()}><TrashIcon /></button>
    <button type="button" className="kh-ib" aria-label="Cancel" title="Cancel" onClick={() => { setConfirming(false); setError(''); }}><XIcon /></button>
    {error ? <span className="kh-d-rename-err" role="alert">{error}</span> : null}
  </span>;
}

export type ChannelRosterProps = Readonly<{
  members: ChannelMembers;
  creatorOwnerId?: string | undefined;
  onRemoveHuman?: RemoveHumanHandler | undefined;
  phase: 'loading' | 'ready' | 'unavailable';
  onOpen(participantId: string): void;
  /** Opens the rename field for one of the viewer's agents; no Rename buttons without it. */
  onRename?: ((participantId: string) => void) | undefined;
  /** The Add agent popover body on the viewer's row. */
  renderAddAgent?: (() => ReactNode) | undefined;
  /** The Colours popover body on the viewer's row (#1308). */
  renderColors?: (() => ReactNode) | undefined;
  /** An agent's reported listening mode; `sync` when absent. */
  modeFor?: ((participantId: string) => ListeningMode) | undefined;
  /** Whether the viewer locked an agent's mode; adds the Lock mode toggle. */
  lockedFor?: ((participantId: string) => boolean) | undefined;
  /** Makes the viewer's agents' mode controls live. */
  onSetMode?: SetModeHandler | undefined;
}>;

/** The roster tree: one group per human, each with the agents it owns. */
export function ChannelRoster({ members, phase, onOpen, onRename, renderAddAgent, renderColors, modeFor, lockedFor, onSetMode, creatorOwnerId, onRemoveHuman }: ChannelRosterProps) {
  const agentsById = new Map(members.agents.map(agent => [agent.participantId as string, agent]));
  const humansById = new Map([members.viewer, ...members.humans].map(human => [human.ownerId, human]));
  return <>
    {phase === 'loading' ? <p className="kh-roster-status" role="status">Checking participants…</p> : null}
    {phase === 'unavailable' ? <p className="kh-roster-status" role="status">Agent presence is unavailable right now.</p> : null}
    {members.groups.map(group => {
      const human = 'notInChannel' in group ? null : humansById.get(group.human.ownerId) ?? null;
      const agents = group.agents.flatMap(agent => agentsById.get(agent.participantId) ?? []);
      const agentCount = agents.length > 0 ? <i>{agents.length} {agents.length === 1 ? 'agent' : 'agents'}</i> : null;
      return <div key={`${group.human.ownerId}:${'notInChannel' in group ? 'absent' : 'member'}`} className="kh-rg">
        <div className="kh-rrow">
          {human ? <button type="button" className="kh-rh" data-kh-human={human.participantId} onClick={() => onOpen(human.participantId)}>
            <MemberAvatar member={human} /><span><b>{human.isViewer ? 'You' : human.name}{human.ownerId === creatorOwnerId ? <span className="kh-owner-tag">OWNER</span> : null}</b>
              {human.email ? <em className="kh-email" title={human.email}>{human.email}</em> : null}<em>{ownerOfLabel(agents.length)}</em></span>{agentCount}
          </button> : <div className="kh-rh">
            <Avatar kind="human" static label={group.human.displayName} hue={agents[0]?.ownerHue ?? 0} initials={agents[0]?.ownerInitials ?? '?'}
              swatch={colorSwatch(agents[0]?.ownerColor)} />
            <span><b>{group.human.displayName}</b><em>Not in this channel</em></span>{agentCount}
          </div>}
          {human && creatorOwnerId === members.viewer.ownerId && human.ownerId !== creatorOwnerId && onRemoveHuman
            ? <RemoveHuman human={human} agents={agents} remove={onRemoveHuman} /> : null}
          {human?.isViewer && renderColors ? <RowPopover label="Colors in this channel" icon={<PaletteIcon />} render={renderColors} /> : null}
          {human?.isViewer && renderAddAgent ? <RowPopover label="Add agent" icon={<AgentIcon />} render={renderAddAgent} /> : null}
        </div>
        {agents.length > 0 ? <div className="kh-ra">{agents.map(agent => <AgentRow key={agent.participantId} agent={agent}
          mode={modeFor?.(agent.participantId) ?? 'sync'} locked={lockedFor?.(agent.participantId)} onOpen={onOpen} onRename={onRename} onSetMode={onSetMode} />)}</div> : null}
      </div>;
    })}
  </>;
}

/** @deprecated Use `ChannelRoster`; the agent list is now the roster tree. */
export const AgentPresencePanel = ChannelRoster;
export type AgentPresencePanelProps = ChannelRosterProps;
