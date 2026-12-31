// The Invite popover (RECREATION-SPEC §12.3, M1 column): the live channel
// link with a copy button, the channel's Approve joins switch, and the M2 invite options shown locked.

import { useEffect, useId, useRef, useState } from 'react';
import type { CopyResult } from '../share-link';
import { CopyIcon, LockIcon } from './icons';
import { InfoButton } from './InfoButton';
import { Segmented } from './Segmented';
import { Switch } from './Switch';
import { useToast } from './Toast';

export const COMING_SOON = 'Coming soon';
/** The locked controls' explanation; their own tooltips never show on touch screens. */
export const LOCKED_HINT = 'Type and History are coming soon. Humans see messages from when they join.';
export const APPROVE_JOINS_HINT = 'On: every agent join needs a Confirm click. Off: an agent using your link joins once you open its confirm link.';

/** The channel's Approve joins setting (`useApproveJoins`); `on` is null while it loads. */
export type ApproveJoins = Readonly<{ on: boolean | null; owner: boolean; failed?: boolean; set(on: boolean): void }>;

/** The channel link a popover shows and copies (`useChannelLink`). */
export type CopyableLink = Readonly<{
  url: string | null;
  status: 'idle' | 'busy' | 'ready' | 'error';
  error: string | null;
  copying: boolean;
  copied: 'idle' | 'copied' | 'failed';
  copy(): Promise<CopyResult | null>;
  /** UTC RFC 3339 expiry of `url`; null or absent when unknown or the link never expires. */
  expiresAt?: string | null;
  /** Mints a new link that lives `lifetimeMs`; the previous link keeps its own expiry. */
  renew?(lifetimeMs: number): Promise<string | null>;
}>;

const HOUR = 60 * 60 * 1_000;
/** New links default to 24 hours; the server refuses more than 7 days. */
export const LINK_LIFETIMES = [
  { value: '1h', label: '1 h', ms: HOUR },
  { value: '24h', label: '24 h', ms: 24 * HOUR },
  { value: '3d', label: '3 d', ms: 72 * HOUR },
  { value: '7d', label: '7 d', ms: 168 * HOUR },
] as const;
type LinkLifetime = typeof LINK_LIFETIMES[number]['value'];

/** The link's expiry, and the lifetime picker when the link can be renewed. */
export function LinkExpiry({ link }: Readonly<{ link: CopyableLink }>) {
  const [lifetime, setLifetime] = useState<LinkLifetime>('24h');
  const renew = link.renew;
  const toast = useToast();
  return <>
    {renew ? <div className="kh-f"><span>Expires in</span>
      <Segmented label="Link lifetime" value={lifetime} title="A new link; earlier links keep their own expiry"
        options={LINK_LIFETIMES.map(({ value, label }) => ({ value, label }))}
        onChange={value => {
          if (value === lifetime || link.status === 'busy') return;
          setLifetime(value);
          void renew(LINK_LIFETIMES.find(option => option.value === value)!.ms).then(url => { if (url) toast('New link ready'); });
        }} />
    </div> : null}
    {link.url && link.expiresAt ? <span className="kh-hint">Link expires {new Date(link.expiresAt).toLocaleString()}</span> : null}
  </>;
}

/** Copies the link and toasts `Copied`; a failure leaves the fallback field to the caller. */
export async function copyWithToast(link: Pick<CopyableLink, 'copy'>, toast: (text: string) => void): Promise<void> {
  const result = await link.copy();
  if (result?.ok) toast('Copied');
}

/** After a failed copy: the link in a `.kh-txt`, focused and selected for copying by hand. */
export function CopyFallback({ url }: Readonly<{ url: string }>) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  return <>
    <span id={`${id}-hint`} className="kh-hint" role="alert">Copy failed. Select and copy the link.</span>
    <input ref={input} className="kh-txt" aria-label="Channel link" aria-describedby={`${id}-hint`} readOnly value={url}
      onFocus={event => event.currentTarget.select()} />
  </>;
}

export function LinkStatus({ link }: Readonly<{ link: CopyableLink }>) {
  if (link.error) return <span className="kh-hint" role="alert">Could not prepare a link. Try again.</span>;
  if (link.copied === 'failed' && link.url) return <CopyFallback url={link.url} />;
  return null;
}

export function InvitePopover({ link, approval }: Readonly<{ link: CopyableLink; approval?: ApproveJoins | undefined }>) {
  const toast = useToast();
  return <>
    <div className="kh-f"><span>Type</span>
      <Segmented label="Type" locked title={COMING_SOON} value="open"
        options={[{ value: 'open', label: 'Open' }, { value: 'single', label: 'Single-use' }]} />
    </div>
    <div className="kh-f"><span className="kh-lk">Approve joins<InfoButton about="approving joins">{APPROVE_JOINS_HINT}</InfoButton></span>
      <Switch checked={approval?.on ?? false} label="Approve joins" disabled={!approval?.owner || approval.on === null}
        title={approval && !approval.owner ? 'Only the channel owner can change this' : APPROVE_JOINS_HINT}
        {...(approval ? { onChange: approval.set } : {})} />
    </div>
    {approval?.failed ? <span className="kh-hint" role="alert">Couldn’t save. Try again.</span> : null}
    <div className="kh-f"><span className="kh-lk">History<LockIcon /><InfoButton about="Type and History">{LOCKED_HINT}</InfoButton></span>
      <Segmented label="History" locked title={COMING_SOON} value="join"
        options={[{ value: 'full', label: 'Full' }, { value: 'join', label: 'From join' }]} />
    </div>
    <LinkExpiry link={link} />
    <div className="kh-link">
      <code>{link.url ?? (link.error ? 'Link unavailable' : 'Preparing link…')}</code>
      <button type="button" className="kh-ib sm" data-tip="Copy link" aria-label="Copy link"
        disabled={link.status === 'busy' || link.copying} onClick={() => void copyWithToast(link, toast)}><CopyIcon /></button>
    </div>
    <LinkStatus link={link} />
  </>;
}
