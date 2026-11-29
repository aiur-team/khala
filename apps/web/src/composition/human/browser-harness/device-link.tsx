import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { DeviceLink, DeviceLinkState } from '../device-link';
import { DeviceLinkPrompt } from '../device-link';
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
    main={<section className="kh-thread" aria-label="Synthetic chat">
      <header className="kh-head"><b>Project launch</b></header>
      <div className="timeline" aria-label="Messages">
        <article className="message-text"><b>Maya</b><p>The revised launch plan is ready. I’ll share the checklist after the review.</p></article>
        <article className="message-text"><b>Kevin</b><p>Thanks. The timeline looks good; let’s confirm the final details tomorrow.</p></article>
      </div>
    </section>}
    overlay={<DeviceLinkPrompt key={current.kind} link={link} />} />;
}

createRoot(document.querySelector('#app')!).render(<DeviceLinkHarness />);
