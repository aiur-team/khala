import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AddAgentPopover } from './AddAgentPopover';
import { copyWithToast, type CopyableLink } from './InvitePopover';
import { ToastProvider } from './Toast';
import { copyShareLink } from '../share-link';

const link: CopyableLink = { url: null, status: 'idle', error: null, copying: false, copied: 'idle', copy: async () => ({ ok: true }) };

describe('AddAgentPopover', () => {
  it('renders the design body', () => {
    const html = renderToStaticMarkup(<ToastProvider><AddAgentPopover link={link} /></ToastProvider>);
    expect(html).toContain('<div class="kh-row2"><button type="button" class="kh-btn pri kh-btn-ic">');
    expect(html).toMatch(/Copy link<\/button><span><button[^>]*aria-label="About adding agents"/);
    expect(html).not.toContain('kh-hint');
  });

  it('writes the channel link to the clipboard and toasts Copied', async () => {
    const writer = vi.fn<(text: string) => Promise<void>>(async () => {});
    const url = 'https://khala.aiur.team/c/release';
    const toast = vi.fn();
    await copyWithToast({ copy: () => copyShareLink(url, writer) }, toast);
    expect(writer).toHaveBeenCalledWith(url);
    expect(toast).toHaveBeenCalledWith('Copied');
  });
});
