// The channel header's one settings button: name, invite, agents, colours and
// the Debug switch. The roster disclosure only shows who is in the channel.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { DEBUG_AGENT_NAME } from '@khala/contracts/m1/harness';
import { AgentIcon, BugIcon, ChevronLeftIcon, GearIcon, PaletteIcon, PencilIcon, ShareIcon } from '../../ui/khala/icons';
import { InfoButton } from '../../ui/khala/InfoButton';
import { Popover } from '../../ui/khala/Popover';
import { Switch } from '../../ui/khala/Switch';
import { useToast } from '../../ui/khala/Toast';

export type SettingsPage = 'menu' | 'rename' | 'invite' | 'agent' | 'colors';
export type DebugSetting = Readonly<{
  on: boolean;
  /** Someone else's debug agent: only they or the channel owner may switch it off. */
  locked: boolean;
  add(): Promise<'asked' | 'failed'>;
  remove(): Promise<'removed' | 'failed'>;
}>;
/** The debug service joins within seconds when it is up. */
export const DEBUG_JOIN_TIMEOUT_MS = 60_000;
export const DEBUG_HINT = `Adds ${DEBUG_AGENT_NAME} for everyone here. Mention it to report a Khala bug. It answers only when mentioned. Recent messages, including earlier ones if this device is linked, then go to Khala’s maintainer and Claude, and bugs become public GitHub issues.`;

/** The switch's transition outlives the popover, so the header button owns it. */
export function useDebugSwitch(setting: DebugSetting | undefined) {
  const toast = useToast();
  const [pending, setPending] = useState<boolean | null>(null);
  const [error, setError] = useState('');
  const on = setting?.on ?? false;
  useEffect(() => {
    if (pending === null) return undefined;
    if (pending === on) { setPending(null); toast(on ? 'Debug on' : 'Debug off'); return undefined; }
    const timer = setTimeout(() => { setPending(null); setError(pending ? 'The debug agent isn’t answering. Try again later.' : 'Couldn’t remove the debug agent. Try again.'); },
      DEBUG_JOIN_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [on, pending, toast]);
  if (!setting) return undefined;
  return { on: pending ?? on, busy: pending !== null, locked: setting.locked, error, async set(next: boolean) {
    setError('');
    setPending(next);
    const result = await (next ? setting.add() : setting.remove()).catch(() => 'failed' as const);
    if (result === 'failed') { setPending(null); setError(next ? 'Couldn’t add the debug agent. Try again.' : 'Couldn’t remove the debug agent. Try again.'); }
  } };
}

export function DebugRow({ debug }: Readonly<{ debug: NonNullable<ReturnType<typeof useDebugSwitch>> }>) {
  return <>
    <div className="kh-cs-row"><BugIcon /><span className="kh-lk">Debug<InfoButton about="Debug">{DEBUG_HINT}</InfoButton></span>
      <Switch label="Debug" checked={debug.on} disabled={debug.busy || debug.locked} onChange={next => void debug.set(next)}
        {...(debug.locked ? { title: 'Only the person who switched it on or the channel owner can switch it off' } : {})} /></div>
    {debug.busy ? <span className="kh-hint" role="status">{debug.on ? 'Adding the debug agent…' : 'Removing the debug agent…'}</span> : null}
    {debug.error ? <span className="kh-hint" role="alert">{debug.error}</span> : null}
  </>;
}

/** One settings page; its back button doubles as the page's title. */
function Page({ title, onBack, children }: Readonly<{ title: string; onBack(): void; children: ReactNode }>) {
  const back = useRef<HTMLButtonElement>(null);
  // The row that opened this page is gone; a page with a field focuses that instead (Popover).
  useEffect(() => { if (!back.current?.parentElement?.contains(document.activeElement)) back.current?.focus(); }, []);
  return <><button ref={back} type="button" className="kh-cs-row kh-cs-back" aria-label={`${title}, back to channel settings`} onClick={onBack}><ChevronLeftIcon /><span>{title}</span></button>{children}</>;
}

export function ChannelSettings({ page, onPage, renderRename, renderShare, renderAddAgent, renderColors, debug: setting }: Readonly<{
  /** The open page; `null` when closed. The thread's Invite button opens `invite` directly. */
  page: SettingsPage | null;
  onPage(page: SettingsPage | null): void;
  renderRename?: ((close: () => void) => ReactNode) | undefined;
  renderShare?: (() => ReactNode) | undefined;
  renderAddAgent?: (() => ReactNode) | undefined;
  renderColors?: (() => ReactNode) | undefined;
  debug?: DebugSetting | undefined;
}>) {
  const cog = useRef<HTMLButtonElement>(null);
  const debug = useDebugSwitch(setting);
  const close = () => onPage(null);
  const pages = [
    { id: 'rename', label: 'Rename channel', icon: <PencilIcon />, render: renderRename && (() => renderRename(close)) },
    { id: 'invite', label: 'Invite', icon: <ShareIcon />, render: renderShare },
    { id: 'agent', label: 'Add agent', icon: <AgentIcon />, render: renderAddAgent },
    { id: 'colors', label: 'Colors', icon: <PaletteIcon />, render: renderColors },
  ] as const;
  if (!debug && pages.every(item => !item.render)) return null;
  const current = pages.find(item => item.id === page);
  return <>
    <button ref={cog} type="button" className="kh-ib" data-tip="Channel settings" aria-label="Channel settings" aria-expanded={page !== null}
      onClick={() => onPage(page === null ? 'menu' : null)}><GearIcon /></button>
    {/* Keyed by page, so each page is placed and focused like a popover of its own. */}
    <Popover key={page ?? 'menu'} anchor={cog} open={page !== null} onClose={close}>
      {current ? <Page title={current.label} onBack={() => onPage('menu')}>{current.render?.()}</Page> : <>
        <div className="kh-pop-h">Channel settings</div>
        <div className="kh-cs">{pages.map(item => item.render ? <button key={item.id} type="button" className="kh-cs-row"
          onClick={() => onPage(item.id)}>{item.icon}<span>{item.label}</span></button> : null)}</div>
        {debug ? <DebugRow debug={debug} /> : null}
      </>}
    </Popover>
  </>;
}
