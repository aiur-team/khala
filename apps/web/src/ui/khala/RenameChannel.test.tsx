import { renderToStaticMarkup } from 'react-dom/server';
import { ToastProvider } from './Toast';
import { describe, expect, it } from 'vitest';
import { RenameChannel, renameChannelError, renameChannelFailure } from './RenameChannel';

const rename = async (title: string) => ({ kind: 'ok' as const, title });

describe('RenameChannel', () => {
  it('starts from the current name, labelled, with Rename off until the name changes', () => {
    const html = renderToStaticMarkup(<ToastProvider><RenameChannel title="Launch" maxBytes={256} rename={rename} onDone={() => undefined} /></ToastProvider>);
    expect(html).toContain('aria-label="Channel name"');
    expect(html).toContain('value="Launch"');
    expect(html).toMatch(/<button type="submit" class="kh-ib ok" aria-label="Rename" title="Rename" disabled="">/);
    expect(html).not.toContain('role="alert"');
  });
  it('shows a rule break inline, tied to the field', () => {
    const html = renderToStaticMarkup(<ToastProvider><RenameChannel title={'x'.repeat(10)} maxBytes={4} rename={rename} onDone={() => undefined} /></ToastProvider>);
    expect(html).toContain('aria-invalid="true"');
    expect(html).toMatch(/aria-describedby="([^"]+)"[\s\S]*id="\1" role="alert">That name is too long\./);
  });
});

describe('renameChannelError', () => {
  it('uses the channel-creation title rules', () => {
    expect(renameChannelError('Launch', 256)).toBeNull();
    expect(renameChannelError('Launch', 3)).toBe('That name is too long.');
    expect(renameChannelError('a\u202Eb', 256)).toBe('That name contains characters that aren’t allowed.');
    expect(renameChannelError('  ', 256)).toBe('That name contains characters that aren’t allowed.');
  });
  it('explains refusals from the port', () => {
    expect(renameChannelFailure({ kind: 'error', code: 'forbidden' })).toBe('You can’t rename this channel.');
    expect(renameChannelFailure({ kind: 'error', code: 'title_too_long' })).toBe('That name is too long.');
    expect(renameChannelFailure({ kind: 'error', code: 'unavailable' })).toBe('Couldn’t rename the channel. Try again.');
  });
});
