import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { CryptoEvent, VerificationPhase } from 'matrix-js-sdk/lib/crypto-api';
import type { DeviceLink, DeviceLinkState, LinkCrypto } from '../device-link';
import { ActiveDeviceLinkPrompt, AfterDeviceLinkPrompt, DeviceLinkPrompt, startDeviceLink } from '../device-link';
import { ChannelNameDialog } from '../../../features/channel/ChannelNameDialog';
import { channelNamePrompts, nameAcknowledgements, type ChannelNameMember } from '../../../features/channel/channel-names';
import { ConversationList } from '../../../ui/conversation/ConversationList';
import { KhalaApp } from '../../../ui/khala/KhalaApp';
import '../../../brand/tokens.css';
import '../../../brand/fonts.css';
import '../../../main.css';

function DeviceLinkHarness() {
  const initial: DeviceLinkState = new URLSearchParams(location.search).has('incoming')
    ? { kind: 'incoming', request: {} as never } : { kind: 'locked' };
  const [current, set] = useState<DeviceLinkState>(initial);
  const link: DeviceLink = {
    state: () => current,
    subscribe: () => () => undefined,
    unlock: () => set({ kind: 'waiting' }),
    approve: () => set({ kind: 'linked', approver: false }),
    dismiss: () => set({ kind: 'idle' }),
    dispose: () => undefined,
  };
  const conversations = [{ id: 'locked', title: 'Project launch', preview: 'Here is the latest update for the launch plan.', timestamp: null, unreadCount: null }];
  return <KhalaApp theme="dark" homeHref="#" inThread={new URLSearchParams(location.search).has('thread')}
    list={<ConversationList conversations={conversations} selectedId="locked"
      query="" onQueryChange={() => undefined} onSelect={() => undefined} onSyncDevices={link.unlock} status="ready" />}
    main={<section className="kh-thread">
      <header className="kh-head"><b>Project launch</b></header>
      <div className="timeline" aria-label="Messages">
        <article className="message-text"><b>Maya</b><p>The revised launch plan is ready. I’ll share the checklist after the review.</p></article>
        <article className="message-text"><b>Kevin</b><p>Thanks. The timeline looks good; let’s confirm the final details tomorrow.</p></article>
      </div>
    </section>}
    overlay={<DeviceLinkPrompt key={current.kind} link={link} />} />;
}

// `?queue` (#1451): a load with a device approval request and two channel name prompts pending, using the
// real device link, gate and dismissal storage. Reloading replays the same pending prompts.
function emitter() {
  const handlers = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    on(name: string, handler: (...args: unknown[]) => void) { handlers.set(name, (handlers.get(name) ?? new Set()).add(handler)); },
    off(name: string, handler: (...args: unknown[]) => void) { handlers.get(name)?.delete(handler); },
    emit(name: string, ...args: unknown[]) { for (const handler of handlers.get(name) ?? []) handler(...args); },
  };
}
const client = Object.assign(emitter(), { getUserId: () => '@me:test', getDeviceId: () => 'LAPTOP' });
const crypto = { getKeyBackupInfo: async () => ({ version: '1' }) } as unknown as LinkCrypto;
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
  void startDeviceLink(client as never, crypto, 'present').then(() => {
    const phone = Object.assign(emitter(), { isSelfVerification: true, initiatedByMe: false, phase: VerificationPhase.Requested,
      otherDeviceId: 'PHONE', cancel: async () => undefined });
    client.emit(CryptoEvent.VerificationRequestReceived, phone);
  });
  createRoot(document.querySelector('#app')!).render(<QueueHarness />);
} else {
  createRoot(document.querySelector('#app')!).render(<DeviceLinkHarness />);
}
