import { useEffect, useRef, useState } from 'react';
import type { AdmissionPort, ChannelAdministrationPort, RoomId } from '@khala/contracts/messaging/index';
import { copyShareLink, type CopyResult } from '../../ui/share-link';
import { AddAgentPopover } from '../../ui/khala/AddAgentPopover';
import { CopyFallback, InvitePopover, type ApproveJoins, type CopyableLink } from '../../ui/khala/InvitePopover';
import { useToast } from '../../ui/khala/Toast';
import type { HumanChannelLinks } from '../../composition/human/channel-links';

type ShareState = Readonly<{ operationId: string; url: string | null; expiresAt: string | null; status: 'idle' | 'busy' | 'ready' | 'error'; error: string | null }>;
const fresh = (): ShareState => ({ operationId: crypto.randomUUID(), url: null, expiresAt: null, status: 'idle', error: null });

// Each popover open remounts the hook, so links are kept in memory per link source and channel until they expire.
const linkCache = new WeakMap<object, Map<RoomId, Readonly<{ url: string; expiresAt: string | null }>>>();
function cachedLink(source: object, roomId: RoomId): Readonly<{ url: string; expiresAt: string | null }> | null {
  const hit = linkCache.get(source)?.get(roomId);
  return hit && (hit.expiresAt === null || Date.parse(hit.expiresAt) > Date.now()) ? hit : null;
}
function cacheLink(source: object, roomId: RoomId, url: string, expiresAt: string | null) {
  const rooms = linkCache.get(source) ?? new Map();
  linkCache.set(source, rooms.set(roomId, { url, expiresAt }));
}

export type ChannelLinkSource = Readonly<{
  admission: Pick<AdmissionPort, 'share'>;
  channelLinks?: Pick<HumanChannelLinks, 'personal'>;
  roomId: RoomId;
}>;

export type ChannelLink = CopyableLink;

/**
 * The channel's one share link. Admission remains server-enforced: the link
 * grants nothing by itself. A personal channel link loads on mount; an
 * admission share is minted on the first copy unless `eager` shows it first.
 * Either is then reused for the session until it expires.
 */
export function useChannelLink(admission: ChannelLinkSource['admission'], channelLinks: ChannelLinkSource['channelLinks'], roomId: RoomId,
  { onCopy = copyShareLink, eager = false }: Readonly<{ onCopy?: ((url: string) => Promise<CopyResult>) | undefined; eager?: boolean }> = {}): ChannelLink {
  const source = channelLinks ?? admission;
  const [link, setLink] = useState<ShareState>(() => {
    const hit = cachedLink(source, roomId);
    return hit ? { ...fresh(), ...hit, status: 'ready' } : fresh();
  });
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [copying, setCopying] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (copiedTimer.current) clearTimeout(copiedTimer.current); }, []);
  useEffect(() => { if (channelLinks || eager) void share(); }, []);

  /** `lifetimeMs` mints a new link with that lifetime; without it an unexpired link is reused. */
  async function share(lifetimeMs?: number): Promise<string | null> {
    const current = lifetimeMs === undefined ? link : { ...fresh(), url: null };
    const set = setLink;
    if (link.status === 'busy') return null;
    if (current.url) return current.url;
    set({ ...current, status: 'busy', error: null });
    try {
      if (channelLinks) {
        const result = await channelLinks.personal(roomId, undefined, lifetimeMs);
        if (result.kind === 'personal_link') {
          cacheLink(source, roomId, result.shareUrl, result.expiresAt);
          set({ ...current, status: 'ready', url: result.shareUrl, expiresAt: result.expiresAt, error: null });
          return result.shareUrl;
        }
        set({ ...current, status: 'error', url: null, error: result.kind });
        return null;
      }
      const result = await admission.share({ operationId: current.operationId, roomId,
        policy: { v: 1, kind: 'link', history: 'none' }, ...(lifetimeMs === undefined ? {} : { lifetimeMs }) });
      if (result.kind === 'ok') {
        cacheLink(source, roomId, result.value.shareUrl, result.value.expiresAt);
        set({ ...current, status: 'ready', url: result.value.shareUrl, expiresAt: result.value.expiresAt, error: null });
        return result.value.shareUrl;
      }
      // An unknown outcome retries the same operation ID; rejected operations get a fresh one.
      set({ ...current, operationId: result.kind === 'outcome_unknown' ? current.operationId : crypto.randomUUID(),
        status: 'error', error: result.kind === 'rejected' ? result.code : 'unavailable' });
    } catch {
      set({ ...current, status: 'error', error: 'unavailable' });
    }
    return null;
  }

  async function copy(): Promise<CopyResult | null> {
    if (copying) return null;
    setCopying(true);
    const url = link.url ?? await share();
    if (!url) { setCopying(false); return null; }
    let result: CopyResult;
    try { result = await onCopy(url); } catch { result = { ok: false, reason: 'unavailable' }; }
    setCopied(result.ok ? 'copied' : 'failed');
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    if (result.ok) copiedTimer.current = setTimeout(() => setCopied('idle'), 2200);
    setCopying(false);
    return result;
  }

  return { url: link.url, expiresAt: link.expiresAt, status: link.status, error: link.error, copying, copied, copy,
    renew: lifetimeMs => share(lifetimeMs) };
}

type Administration = Pick<ChannelAdministrationPort, 'approveJoins' | 'setApproveJoins'>;

/** The channel's Approve joins setting, read fresh on every mount (each popover open); undefined without the port. */
export function useApproveJoins(administration: Administration | undefined, roomId: RoomId): ApproveJoins | undefined {
  const [state, setState] = useState<Readonly<{ on: boolean | null; owner: boolean; failed?: boolean }>>({ on: null, owner: false });
  const toast = useToast();
  useEffect(() => {
    const abort = new AbortController();
    void administration?.approveJoins?.(roomId, { signal: abort.signal }).then(result => {
      if (!abort.signal.aborted && result.kind === 'ok') setState(result.value);
    }, () => undefined);
    return () => abort.abort();
  }, [administration, roomId]);
  if (!administration?.approveJoins || !administration.setApproveJoins) return undefined;
  const { approveJoins, setApproveJoins } = administration;
  return { ...state, set(on) {
    setState(current => ({ ...current, on, failed: false }));
    // A refused or failed save shows the stored value again.
    void setApproveJoins({ roomId, on }).then(result => result.kind === 'ok', () => false).then(async saved => {
      if (saved) { toast('Saved'); return; }
      const stored = await approveJoins(roomId).catch(() => null);
      setState(current => ({ ...(stored?.kind === 'ok' ? stored.value : { ...current, on: null }), failed: true }));
    });
  } };
}

/** The Invite popover body over this channel's live link. */
export function ChannelInvite({ admission, channelLinks, roomId, onCopy, administration }: ChannelLinkSource & Readonly<{
  onCopy?: (url: string) => Promise<CopyResult>; administration?: Administration | undefined }>) {
  return <InvitePopover link={useChannelLink(admission, channelLinks, roomId, { onCopy, eager: true })}
    approval={useApproveJoins(administration, roomId)} />;
}

/** The Add agent popover body: the same link is the agent's `join` input (C7). */
export function ChannelAddAgent({ admission, channelLinks, roomId, onCopy }: ChannelLinkSource & Readonly<{ onCopy?: (url: string) => Promise<CopyResult> }>) {
  return <AddAgentPopover link={useChannelLink(admission, channelLinks, roomId, { onCopy })} />;
}

/** Admission remains server-enforced; this control shares one link and reports copy feedback. */
export function ChannelSharePanel({ admission, channelLinks, roomId, onCopy = copyShareLink }: Readonly<{
  admission: Pick<AdmissionPort, 'share'>;
  channelLinks?: Pick<HumanChannelLinks, 'personal'>;
  roomId: RoomId;
  onCopy?: (url: string) => Promise<CopyResult>;
}>) {
  const link = useChannelLink(admission, channelLinks, roomId, { onCopy });
  const actionLabel = channelLinks ? 'Copy my channel link' : 'Copy channel invite link';
  return <section className="channel-share" aria-label="Share channel">
    <button type="button" className="aiur-shell__icon-button" aria-label={actionLabel} title={actionLabel} onClick={() => void link.copy()} disabled={link.status === 'busy' || link.copying}>
      <svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 16V2m-5 5 5-5 5 5"/><path d="M4 13v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6"/></svg>
    </button>
    {link.error ? <p className="channel-share__feedback" role="alert">Could not prepare a link. Try again.</p> : null}
    {link.copied === 'copied' ? <p className="channel-share__feedback" role="status">Copied</p> : null}
    {link.copied === 'failed' && link.url ? <div className="channel-share__feedback channel-share__fallback">
      <CopyFallback url={link.url} />
    </div> : null}
  </section>;
}
