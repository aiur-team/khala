import { afterEach, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { HistoryShareNotice, setUnsharedHistory } from './history-share-notice';

afterEach(() => { setUnsharedHistory([]); });

it('tells the owner which agents in this channel missed earlier messages, and offers device approval', () => {
  expect(renderToStaticMarkup(<HistoryShareNotice roomId="!a:test" />)).toBe('');
  setUnsharedHistory([{ roomId: '!a:test', userId: '@agent-1:test', name: 'Claude' }, { roomId: '!b:test', userId: '@agent-2:test', name: 'Codex' }]);
  const html = renderToStaticMarkup(<HistoryShareNotice roomId="!a:test" />);
  expect(html).toContain('Earlier messages weren&#x27;t shared with Claude: this device isn&#x27;t verified.');
  expect(html).not.toContain('Codex');
  expect(html).toContain('Verify this device');
  setUnsharedHistory([]);
  expect(renderToStaticMarkup(<HistoryShareNotice roomId="!a:test" />)).toBe('');
});
