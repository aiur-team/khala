import { afterEach, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { HistoryShareNotice, setUnsharedHistory } from './history-share-notice';

afterEach(() => { setUnsharedHistory([]); });

it('tells the owner which agents in this channel missed earlier messages, and offers to link this device', () => {
  expect(renderToStaticMarkup(<HistoryShareNotice roomId="!a:test" />)).toBe('');
  setUnsharedHistory([{ roomId: '!a:test', userId: '@agent-1:test', name: 'Claude' }, { roomId: '!b:test', userId: '@agent-2:test', name: 'Codex' }]);
  const html = renderToStaticMarkup(<HistoryShareNotice roomId="!a:test" />);
  expect(html).toContain('Claude can&#x27;t read earlier messages until you link this device. You do this once, not per channel.');
  expect(html).not.toContain('Codex');
  expect(html).toContain('>Link this device</button>');
  setUnsharedHistory([]);
  expect(renderToStaticMarkup(<HistoryShareNotice roomId="!a:test" />)).toBe('');
});
