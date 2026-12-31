import { Profiler, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { EventRef } from '@khala/contracts/messaging/index';
import type { TypingPort } from '../../../ui/conversation/ports';
import { AiurShell } from '../../../shell/AiurShell';
import { KhalaPageFrame } from '../../../shell/KhalaPageFrame';
import type { NavigationItem } from '../../../shell/types';
import { TimelineScreen } from '../TimelineScreen';
import { createTimelineController } from '../controller';
import { createFakeChannelPort } from './fake-channel-port';

const navigation: NavigationItem[] = [{ id: 'timeline', label: 'Conversation', href: '#timeline', current: true }];

const params = new URLSearchParams(location.search);
const harness = createFakeChannelPort(params.has('empty'));
// Sparse raw pages exercise viewport filling.
const baseController = createTimelineController(harness.port, harness.roomId, { generation: 1, pageSize: params.has('sparse') ? 1 : params.has('busy') ? 50 : 20 });
const controller = baseController;

declare global {
  interface Window {
    __timelineHarness: {
      readEvents: string[];
      historyCalls: () => number;
      failHistory: (times: number) => void;
      loadOlder: () => Promise<unknown>;
      hydratingBacklog: () => boolean;
      rows: () => number;
      items: () => number;
      reviewRenderCalls: () => number;
      delayHistory: () => void;
      releaseHistory: () => void;
      showUnavailable: () => void;
      decryptUnavailable: () => void;
      pushLiveMessage: (body: string) => void;
      pushEvent: (id: string, from: 'agent' | 'viewer', input: Record<string, unknown>) => void;
      releaseNextSend: () => void;
      delayNextSend: () => void;
      releaseDelayedSend: () => void;
      bumpGeneration: () => void;
      revokeMembership: () => void;
      editMessage: (eventId: string, body: string) => void;
      emitUnchanged: () => void;
      /** Row renders by event ID, counted through the review slot each readable row draws. */
      rowRenders: () => Record<string, number>;
      /** React commits of the timeline screen. */
      commits: () => number;
      /** Milliseconds React spent rendering the timeline screen. */
      renderMs: () => number;
      setTypers: (names: readonly string[]) => void;
      /** Re-renders the parent with fresh callback props, as presence and receipt updates do in the app. */
      rerenderParent: () => void;
    };
  }
}
const readEvents: string[] = [];
let reviewRenderCalls = 0;
const rowRenders: Record<string, number> = {};
let commits = 0;
let renderMs = 0;
let typers: (names: readonly string[]) => void = () => undefined;
const typing: TypingPort = { subscribe: (_roomId, onNames) => { typers = onNames; return () => { typers = () => undefined; }; }, set: () => undefined };
let rerenderParent = () => undefined as void;
window.__timelineHarness = {
  readEvents,
  historyCalls: harness.historyCalls,
  failHistory: harness.failHistory,
  loadOlder: () => baseController.loadOlder(),
  hydratingBacklog: baseController.isHydratingBacklog,
  rows: () => baseController.getSnapshot().rows?.length ?? 0,
  items: () => baseController.getSnapshot().items.length,
  reviewRenderCalls: () => reviewRenderCalls,
  delayHistory: harness.delayHistory,
  releaseHistory: harness.releaseHistory,
  showUnavailable: harness.showUnavailable,
  decryptUnavailable: harness.decryptUnavailable,
  pushLiveMessage: harness.pushLiveMessage,
  pushEvent: harness.pushEvent,
  releaseNextSend: harness.releaseNextSend,
  delayNextSend: harness.delayNextSend,
  releaseDelayedSend: harness.releaseDelayedSend,
  bumpGeneration: harness.bumpGeneration,
  revokeMembership: harness.revokeMembership,
  editMessage: harness.editMessage,
  emitUnchanged: harness.emitUnchanged,
  rowRenders: () => ({ ...rowRenders }),
  commits: () => commits,
  renderMs: () => renderMs,
  setTypers: names => typers(names),
  rerenderParent: () => rerenderParent(),
};

const approvals = {
  viewerUserId: params.get('approvals') === 'other' ? '@bob:s' : '@alice:s', userIdOf: (id: string) => `@${id}:s`,
  nameOf: (id: string) => id === '@alice:s' ? 'Alice' : undefined,
  // The first answer fails, as a dropped connection would.
  decide: async (request: string, decision: 'approved' | 'denied') => {
    decisions += 1;
    if (decisions === 1) return 'failed' as const;
    harness.pushEvent('$decision', 'viewer', { kind: 'approval', data: { request, decision } });
    return 'sent' as const;
  },
};
let decisions = 0;

function Harness() {
  const [, setTick] = useState(0);
  rerenderParent = () => setTick(tick => tick + 1);
  return (
    <AiurShell mode="standalone" navigation={navigation} theme={{ theme: new URLSearchParams(location.search).get('theme') === 'light' ? 'light' : 'dark', onThemeChange: () => {} }} collapsed={false} onCollapsedChange={() => {}}>
      <KhalaPageFrame model={{ title: 'Conversation', labelledBy: 'timeline-heading' }}>
        <Profiler id="timeline" onRender={(_id, _phase, actual) => { commits += 1; renderMs += actual; }}>
          <TimelineScreen
            onReadLatest={eventId => { readEvents.push(eventId); }}
            controller={controller}
            roomPort={harness.port}
            roomId={harness.roomId}
            viewer={harness.viewer}
            typing={typing}
            // Fresh functions per parent render, like the app's presence-backed props.
            seenBy={() => []}
            agentState={() => undefined}
            {...(params.has('approvals') ? { approvals } : { renderReviewAction })}
          />
        </Profiler>
      </KhalaPageFrame>
    </AiurShell>
  );
}

function renderReviewAction(ref: EventRef) {
  reviewRenderCalls += 1;
  rowRenders[ref.eventId] = (rowRenders[ref.eventId] ?? 0) + 1;
  return <button data-testid={`review-${ref.eventId}`}>Review {ref.eventId}</button>;
}

createRoot(document.getElementById('root')!).render(<Harness />);
