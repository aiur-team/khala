// The one device link of this page and the card that shows it (`device-link-flow.ts` has the steps). The local app
// draws the same shell and must stay free of Matrix, so this file takes only types from the flow.

import { useSyncExternalStore, type ReactNode } from 'react';
import type { DeviceLink, DeviceLinkFailure } from './device-link-flow';
import type { DeviceKind } from './device-link-signals';
import './device-link.css';

let activeDeviceLink: DeviceLink | null = null;
let startRequestedBeforeReady = false;
const activeListeners = new Set<() => void>();
function setActiveDeviceLink(link: DeviceLink | null): void {
  activeDeviceLink = link;
  for (const listener of activeListeners) listener();
}
const readActiveDeviceLink = () => activeDeviceLink;
function subscribeActiveDeviceLink(listener: () => void): () => void {
  activeListeners.add(listener);
  return () => { activeListeners.delete(listener); };
}
const useActiveDeviceLink = () => useSyncExternalStore(subscribeActiveDeviceLink, readActiveDeviceLink, readActiveDeviceLink);

/** Starts linking from the channel list or from a channel's notice. */
export function linkDevice(): void {
  if (activeDeviceLink) activeDeviceLink.start();
  else startRequestedBeforeReady = true;
}

const DEVICES: Record<DeviceKind, string> = {
  iphone: 'An iPhone', ipad: 'An iPad', android: 'An Android device', mac: 'A Mac', windows: 'A Windows PC', linux: 'A Linux computer', other: 'Another device',
};
const FAILURES: Record<DeviceLinkFailure, string> = {
  no_answer: "Your other device didn't answer.",
  mismatch: "The emoji didn't match, so nothing was linked.",
  stopped: 'Linking was stopped on your other device.',
  error: "Couldn't link these devices.",
};

export function DeviceLinkPrompt({ link }: Readonly<{ link: DeviceLink }>) {
  const state = useSyncExternalStore(link.subscribe, link.state, link.state);
  if (state.kind === 'idle') return null;
  const body = (() => {
    switch (state.kind) {
      case 'waiting': return <>
        <p className="kh-devlink-p">Open Khala on your other device and tap Approve.</p>
        <p className="kh-devlink-note">Nothing there? Reload Khala on that device.</p>
        <button type="button" className="kh-btn" onClick={link.dismiss}>Cancel</button>
      </>;
      case 'incoming': return <>
        <p className="kh-devlink-p">{DEVICES[state.from]} signed in as you wants to link with this device. Approve only if it's yours.</p>
        {state.unlinksOthers ? <p className="kh-devlink-note">Approving here unlinks the devices you linked before. If you still have one, approve there instead.</p> : null}
        <button type="button" className="kh-btn pri" onClick={link.approve}>Approve</button>
        <button type="button" className="kh-btn" onClick={link.dismiss}>Not mine</button>
      </>;
      case 'connecting': return <>
        <p className="kh-devlink-p">Connecting. Keep Khala open on both devices.</p>
        <button type="button" className="kh-btn" onClick={link.dismiss}>Cancel</button>
      </>;
      case 'compare': return <>
        <p className="kh-devlink-p">Check that both devices show these emoji, in this order.</p>
        <ol className="kh-devlink-emoji" aria-label="Emoji">
          {(state.sas.sas.emoji ?? []).map(([emoji, name], index) => <li key={index}><span aria-hidden="true">{emoji}</span>{name}</li>)}
        </ol>
        <button type="button" className="kh-btn pri" onClick={link.confirm}>They match</button>
        <button type="button" className="kh-btn" onClick={link.dismiss}>They don't match</button>
      </>;
      case 'confirmed': return <>
        <p className="kh-devlink-p">Now tap “They match” on your other device.</p>
        <button type="button" className="kh-btn" onClick={link.dismiss}>Cancel</button>
      </>;
      case 'linked': return <>
        <p className="kh-devlink-p">Your devices are linked. Earlier messages show up in a moment.</p>
        <button type="button" className="kh-btn" onClick={link.dismiss}>Done</button>
      </>;
      case 'failed': return <>
        <p className="kh-devlink-p">{FAILURES[state.reason]}</p>
        <button type="button" className="kh-btn pri" onClick={link.start}>Try again</button>
        <button type="button" className="kh-btn" onClick={link.dismiss}>Close</button>
      </>;
    }
  })();
  return <section className="kh-devlink" role="dialog" aria-label="Link devices">{body}</section>;
}

/**
 * The running device link's prompt. The owner shell renders it inside `.khala-app`, the root that
 * scopes the theme tokens and button styles; mounted anywhere else the card has no background (#1442).
 */
export function ActiveDeviceLinkPrompt() {
  const link = useActiveDeviceLink();
  return link ? <DeviceLinkPrompt link={link} /> : null;
}

const subscribeNothing = () => () => undefined;
/** Whether this device is linked; null while that is unknown. */
export function useDeviceLinked(): boolean | null {
  const link = useActiveDeviceLink();
  const read = () => link?.linked() ?? null;
  return useSyncExternalStore(link?.subscribe ?? subscribeNothing, read, read);
}

/**
 * Load-time prompts show one at a time (#1451): the device link prompt goes first, and `children`
 * (the channel name prompt) appear only once it is answered or dismissed.
 */
export function AfterDeviceLinkPrompt({ children }: Readonly<{ children?: ReactNode }>) {
  const link = useActiveDeviceLink();
  const read = () => link?.state().kind ?? 'idle';
  return useSyncExternalStore(link?.subscribe ?? subscribeNothing, read, read) === 'idle' ? children : null;
}

/** Shows this signed-in device's link until the returned function ends it. */
export function showDeviceLink(link: DeviceLink): () => void {
  setActiveDeviceLink(link);
  if (startRequestedBeforeReady) {
    startRequestedBeforeReady = false;
    link.start();
  }
  return () => {
    if (activeDeviceLink === link) setActiveDeviceLink(null);
    link.dispose();
  };
}
