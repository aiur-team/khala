import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ClientEvent } from 'matrix-js-sdk';
import { ActiveDeviceLinkPrompt, AfterDeviceLinkPrompt, DeviceLinkPrompt, showDeviceLink } from '../device-link';
import { createDeviceLink, type DeviceLink, type DeviceLinkState, type LinkCrypto } from '../device-link-flow';
import { listenForLinkSignals } from '../device-link-signals';
import { ChannelNameDialog } from '../../../features/channel/ChannelNameDialog';
import { channelNamePrompts, nameAcknowledgements, type ChannelNameMember } from '../../../features/channel/channel-names';
import { ConversationList } from '../../../ui/conversation/ConversationList';
import { KhalaApp } from '../../../ui/khala/KhalaApp';
import '../../../brand/tokens.css';
import '../../../brand/fonts.css';
import '../../../main.css';

const emoji: [string, string][] = [['🐶', 'Dog'], ['🔑', 'Key'], ['✏️', 'Pencil'], ['👍', 'Thumbs Up'], ['🎺', 'Trumpet'], ['🔒', 'Lock'], ['⏰', 'Clock']];
const compare: DeviceLinkState = { kind: 'compare', sas: { sas: { emoji }, confirm: async () => undefined, mismatch: () => undefined, cancel: () => undefined } };

/** The prompt's steps, driven by its own buttons. `?asked` starts on the device that approves. */
function DeviceLinkHarness() {
  const [current, set] = useState<DeviceLinkState>(new URLSearchParams(location.search).has('asked')
    ? { kind: 'incoming', from: 'iphone', unlinksOthers: true } : { kind: 'idle' });
  const link: DeviceLink = {
    state: () => current,
    linked: () => false,
    subscribe: () => () => undefined,
    start: () => set({ kind: 'waiting' }),
    approve: () => set(compare),
    confirm: () => set({ kind: 'confirmed' }),
    dismiss: () => set(current.kind === 'compare' ? { kind: 'failed', reason: 'mismatch' } : { kind: 'idle' }),
    dispose: () => undefined,
  };
  const conversations = [{ id: 'locked', title: 'Project launch', preview: 'Here is the latest update for the launch plan.', timestamp: null, unreadCount: null }];
  return <KhalaApp theme="dark" homeHref="#" inThread={new URLSearchParams(location.search).has('thread')}
    list={<ConversationList conversations={conversations} selectedId="locked"
      query="" onQueryChange={() => undefined} onSelect={() => undefined} onLinkDevice={link.start} deviceLinked={false} status="ready" />}
    main={<section className="kh-thread">
      <header className="kh-head"><b>Project launch</b></header>
      <div className="timeline" aria-label="Messages">
        <article className="message-text"><b>Maya</b><p>The revised launch plan is ready. I’ll share the checklist after the review.</p></article>
        <article className="message-text"><b>Kevin</b><p>Thanks. The timeline looks good; let’s confirm the final details tomorrow.</p></article>
      </div>
    </section>}
    overlay={<DeviceLinkPrompt key={current.kind} link={link} />} />;
}

// `?queue` (#1451): a load with a request from another device and two channel name prompts pending, using the
// real device link, gate and dismissal storage. Reloading replays the same pending prompts.
function emitter() {
  const handlers = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    on(name: string, handler: (...args: unknown[]) => void) { handlers.set(name, (handlers.get(name) ?? new Set()).add(handler)); },
    off(name: string, handler: (...args: unknown[]) => void) { handlers.get(name)?.delete(handler); },
    emit(name: string, ...args: unknown[]) { for (const handler of handlers.get(name) ?? []) handler(...args); },
  };
}
const client = Object.assign(emitter(), { getUserId: () => '@me:test', getDeviceId: () => 'LAPTOP', sendToDevice: async () => ({}) });
const crypto = {
  userHasCrossSigningKeys: async () => true,
  getCrossSigningStatus: async () => ({ privateKeysCachedLocally: { masterKey: true, selfSigningKey: true, userSigningKey: true } }),
  getDeviceVerificationStatus: async () => ({ crossSigningVerified: true }),
  getKeyBackupInfo: async () => ({ version: '1' }), isKeyBackupTrusted: async () => ({ trusted: true }),
  getVerificationRequestsToDeviceInProgress: () => [],
} as unknown as LinkCrypto;
const members: ChannelNameMember[] = [
  { participantId: 'maya', kind: 'human', name: 'kevin', ownerId: 'maya', since: 1 },
  { participantId: 'me', kind: 'human', name: 'kevin', ownerId: 'me', since: 2 },
  { participantId: 'agent', kind: 'agent', name: 'kevin-Claude-2', ownerId: 'me', since: 3 },
  { participantId: 'theirs', kind: 'agent', name: 'kevin-Claude', ownerId: 'maya', since: 0 },
];
const acknowledgements = nameAcknowledgements('me', 'launch');

function QueueHarness() {
  const [, setAcknowledged] = useState(0);
  const prompt = channelNamePrompts({ members, viewerParticipantId: 'me', viewerOwnerId: 'me', acknowledged: acknowledgements.has })[0];
  return <KhalaApp theme="dark" homeHref="#"
    main={<section className="kh-thread"><header className="kh-head"><b>Project launch</b></header>
      <AfterDeviceLinkPrompt>{prompt ? <ChannelNameDialog key={prompt.participantId} prompt={prompt} onSave={async () => ({ kind: 'ok' })}
        onDismiss={() => { acknowledgements.add(prompt.participantId, prompt.name); setAcknowledged(count => count + 1); }} /> : null}</AfterDeviceLinkPrompt>
    </section>}
    overlay={<ActiveDeviceLinkPrompt />} />;
}

if (new URLSearchParams(location.search).has('queue')) {
  void createDeviceLink({ client: client as never, crypto, crossSigning: 'present', signals: listenForLinkSignals(client as never), replaceAccountKeys: async () => undefined }).then(link => {
    showDeviceLink(link);
    client.emit(ClientEvent.ReceivedToDeviceMessage, { message: { type: 'com.khala.device_link.v1', sender: '@me:test',
      content: { kind: 'ask', id: 'phone-1', device_id: 'PHONE', sent_at: Date.now(), holds_keys: false, device_kind: 'iphone' } }, encryptionInfo: null });
  });
  createRoot(document.querySelector('#app')!).render(<QueueHarness />);
} else {
  createRoot(document.querySelector('#app')!).render(<DeviceLinkHarness />);
}
