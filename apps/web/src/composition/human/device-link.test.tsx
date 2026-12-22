import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ActiveDeviceLinkPrompt, AfterDeviceLinkPrompt, DeviceLinkPrompt, linkDevice, showDeviceLink, useDeviceLinked } from './device-link';
import type { DeviceLink, DeviceLinkState } from './device-link-flow';

function linkWith(state: DeviceLinkState, linked: boolean | null = false) {
  return { state: () => state, linked: () => linked, subscribe: () => () => undefined,
    start: vi.fn(), approve: vi.fn(), confirm: vi.fn(), dismiss: vi.fn(), dispose: vi.fn() } satisfies DeviceLink;
}
/** What a person reads and can tap. */
function card(state: DeviceLinkState): string[] {
  const html = renderToStaticMarkup(<DeviceLinkPrompt link={linkWith(state)} />).replaceAll('&#x27;', "'");
  return [...html.matchAll(/<(p|button)[^>]*>(.*?)<\/\1>/gu)].map(([, tag, text]) => tag === 'button' ? `[${text}]` : text!);
}
const sas = { sas: { emoji: [['🐶', 'Dog'], ['🔑', 'Key']] as [string, string][] }, confirm: async () => undefined, mismatch: () => undefined, cancel: () => undefined };

describe('the device link prompt (#1420)', () => {
  it.each<[DeviceLinkState, string[]]>([
    [{ kind: 'idle' }, []],
    [{ kind: 'waiting' }, ['Open Khala on your other device and tap Approve.', 'Nothing there? Reload Khala on that device.', '[Cancel]']],
    [{ kind: 'incoming', from: 'iphone', unlinksOthers: false },
      ["An iPhone signed in as you wants to link with this device. Approve only if it's yours.", '[Approve]', '[Not mine]']],
    [{ kind: 'incoming', from: 'other', unlinksOthers: true }, ["Another device signed in as you wants to link with this device. Approve only if it's yours.",
      'Approving here unlinks the devices you linked before. If you still have one, approve there instead.', '[Approve]', '[Not mine]']],
    [{ kind: 'connecting' }, ['Connecting. Keep Khala open on both devices.', '[Cancel]']],
    [{ kind: 'compare', sas }, ['Check that both devices show these emoji, in this order.', '[They match]', "[They don't match]"]],
    [{ kind: 'confirmed' }, ['Now tap “They match” on your other device.', '[Cancel]']],
    [{ kind: 'linked' }, ['Your devices are linked. Earlier messages show up in a moment.', '[Done]']],
    [{ kind: 'failed', reason: 'no_answer' }, ["Your other device didn't answer.", '[Try again]', '[Close]']],
    [{ kind: 'failed', reason: 'mismatch' }, ["The emoji didn't match, so nothing was linked.", '[Try again]', '[Close]']],
    [{ kind: 'failed', reason: 'stopped' }, ['Linking was stopped on your other device.', '[Try again]', '[Close]']],
    [{ kind: 'failed', reason: 'error' }, ["Couldn't link these devices.", '[Try again]', '[Close]']],
  ])('%j', (state, expected) => { expect(card(state)).toEqual(expected); });

  it('names each emoji, in order', () => {
    expect(renderToStaticMarkup(<DeviceLinkPrompt link={linkWith({ kind: 'compare', sas })} />))
      .toContain('<ol class="kh-devlink-emoji" aria-label="Emoji"><li><span aria-hidden="true">🐶</span>Dog</li><li><span aria-hidden="true">🔑</span>Key</li></ol>');
  });
});

describe('the running device link', () => {
  it('holds other load prompts back while its own shows (#1451)', () => {
    const other = <AfterDeviceLinkPrompt><p>name prompt</p></AfterDeviceLinkPrompt>;
    expect(renderToStaticMarkup(other)).toContain('name prompt');
    const link = linkWith({ kind: 'incoming', from: 'mac', unlinksOthers: false });
    const stop = showDeviceLink(link);
    const html = renderToStaticMarkup(<><ActiveDeviceLinkPrompt />{other}</>);
    expect(html).toContain('A Mac signed in as you');
    expect(html).not.toContain('name prompt');
    stop();
    expect(link.dispose).toHaveBeenCalledOnce();
    expect(renderToStaticMarkup(<><ActiveDeviceLinkPrompt />{other}</>)).toBe('<p>name prompt</p>');
  });

  it('says whether this device is linked, once that is known', () => {
    const Linked = () => <i>{String(useDeviceLinked())}</i>;
    expect(renderToStaticMarkup(<Linked />)).toBe('<i>null</i>');
    const stop = showDeviceLink(linkWith({ kind: 'idle' }, true));
    expect(renderToStaticMarkup(<Linked />)).toBe('<i>true</i>');
    stop();
  });

  it('starts from the channel list, also when that was tapped before the link was ready', () => {
    linkDevice();
    const link = linkWith({ kind: 'idle' });
    const stop = showDeviceLink(link);
    expect(link.start).toHaveBeenCalledTimes(1);
    linkDevice();
    expect(link.start).toHaveBeenCalledTimes(2);
    stop();
  });
});
