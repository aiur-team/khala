import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DebugRow } from './ChannelSettings';

const row = (debug: Partial<Parameters<typeof DebugRow>[0]['debug']>) => renderToStaticMarkup(<DebugRow debug={{
  on: false, busy: false, locked: false, error: '', set: async () => undefined, ...debug }} />);

describe('DebugRow', () => {
  it('says what the switch shares before it is on', () => {
    expect(row({})).toContain('aria-checked="false"');
    expect(row({})).toContain('public GitHub issues');
  });
  it('locks while joining and for someone else’s agent, and reports failures', () => {
    expect(row({ on: true, busy: true })).toMatch(/disabled=""[^]*Adding the debug agent…/);
    expect(row({ on: true, locked: true })).toContain('disabled=""');
    expect(row({ error: 'No answer' })).toContain('role="alert">No answer');
  });
});
