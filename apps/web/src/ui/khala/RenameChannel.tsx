// The Rename channel popover body: the channel's own name for everyone in it,
// checked by the same title rules as New channel.

import { useEffect, useId, useRef, useState } from 'react';
import { validateTitle } from '../../features/create-channel/controller';
import { channelTitleMessage } from './NewChannelPopover';
import { CheckIcon } from './icons';
import { useToast } from './Toast';
import type { ChannelTitleResult } from '../../features/channel/ports';

/** The draft's problem, or `null` when it can be saved. */
export function renameChannelError(draft: string, maxBytes: number): string | null {
  const trimmed = draft.trim();
  return channelTitleMessage(trimmed === '' ? 'title_invalid' : validateTitle(trimmed, { maxRoomTitleBytes: maxBytes }));
}

export function renameChannelFailure(result: Extract<ChannelTitleResult, { kind: 'error' }>): string {
  if (result.code === 'forbidden') return 'You can’t rename this channel.';
  return channelTitleMessage(result.code) ?? 'Couldn’t rename the channel. Try again.';
}

export function RenameChannel({ title, maxBytes, rename, onDone }: Readonly<{
  title: string;
  maxBytes: number;
  rename(title: string): Promise<ChannelTitleResult>;
  onDone(): void;
}>) {
  const toast = useToast();
  const [draft, setDraft] = useState(title);
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);
  const errorId = useId();
  // An empty draft only disables Rename; it says nothing until the viewer types.
  const rule = draft.trim() === '' ? null : renameChannelError(draft, maxBytes);
  const message = rule ?? failure;
  const blocked = rule !== null || draft.trim() === '' || draft.trim() === title || saving;

  async function submit(): Promise<void> {
    setSaving(true);
    setFailure(null);
    const result = await rename(draft).catch((): ChannelTitleResult => ({ kind: 'error', code: 'unavailable' }));
    if (result.kind === 'ok') toast('Renamed');
    if (!live.current) return;
    setSaving(false);
    if (result.kind === 'ok') onDone();
    else setFailure(renameChannelFailure(result));
  }

  return <form className="kh-pop-form" noValidate onSubmit={event => { event.preventDefault(); if (!blocked) void submit(); }}>
    <div className="kh-row2"><input className="kh-txt" aria-label="Channel name" maxLength={60} autoComplete="off" value={draft} disabled={saving}
      aria-invalid={message ? true : undefined} {...(message ? { 'aria-describedby': errorId } : {})}
      onChange={event => { setDraft(event.target.value); setFailure(null); }} />
    <button type="submit" className="kh-ib ok" aria-label="Rename" title="Rename" disabled={blocked}><CheckIcon /></button></div>
    {message ? <div className="kh-hint kh-new-err" id={errorId} role="alert">{message}</div> : null}
  </form>;
}
