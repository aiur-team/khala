import { EventEmitter } from 'node:events';
import { ClientEvent } from 'matrix-js-sdk';
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api';
import { afterEach, expect, it, vi } from 'vitest';
import { ASK_TTL_MS, deviceKind, listenForLinkSignals, type LinkNews, type LinkSignal } from './device-link-signals';

afterEach(() => { vi.useRealTimers(); });

type Batch = Map<string, Map<string, Record<string, unknown>>>;
function phone(deviceId: string) {
  const client = Object.assign(new EventEmitter(), { getUserId: () => '@me:test', getDeviceId: () => deviceId, sendToDevice: vi.fn<(type: string, batch: Batch) => Promise<object>>(async () => ({})) });
  const receive = (content: unknown, sender = '@me:test', type = 'com.khala.device_link.v1') => {
    client.emit(ClientEvent.ReceivedToDeviceMessage, { message: { type, sender, content }, encryptionInfo: null });
  };
  return { client, receive, signals: listenForLinkSignals(client as never) };
}
const ask: LinkSignal = { kind: 'ask', id: 'a1', holdsKeys: true, deviceKind: 'iphone' };

it('carries each signal to every other device of the account', async () => {
  const one = phone('ONE'), two = phone('TWO');
  const news: LinkNews[] = [];
  two.signals.listen(next => news.push(next));
  for (const signal of [ask, { kind: 'stop', id: 'a1' }, { kind: 'backed_up' }] as const) await one.signals.send(signal);
  for (const [type, batch] of one.client.sendToDevice.mock.calls) {
    expect([type, [...batch.keys()], [...batch.get('@me:test')!.keys()]]).toEqual(['com.khala.device_link.v1', ['@me:test'], ['*']]);
    two.receive(batch.get('@me:test')!.get('*'));
  }
  expect(news).toEqual([{ ...ask, deviceId: 'ONE' }, { kind: 'stop', id: 'a1' }, { kind: 'restore' }]);
});

it('hands over what came before anyone listened, and nothing after it is stopped', () => {
  const { client, receive, signals } = phone('TWO');
  const content = { kind: 'stop', id: 'a1', device_id: 'ONE', sent_at: Date.now() };
  receive(content);
  client.emit(CryptoEvent.KeyBackupDecryptionKeyCached, '1');
  const listener = vi.fn();
  const stopListening = signals.listen(listener);
  expect(listener.mock.calls).toEqual([[{ kind: 'stop', id: 'a1' }], [{ kind: 'restore' }]]);
  stopListening();
  signals.stop();
  receive(content);
  expect(listener).toHaveBeenCalledTimes(2);
  expect(client.eventNames().flatMap(name => client.listeners(name))).toEqual([]);
});

it('ignores other people, its own messages, late requests and anything malformed', () => {
  vi.useFakeTimers();
  const { receive, signals } = phone('TWO');
  const listener = vi.fn();
  signals.listen(listener);
  const good = { kind: 'ask', id: 'a1', device_id: 'ONE', sent_at: Date.now(), holds_keys: true, device_kind: 'iphone' };
  receive(good, '@other:test');
  receive(good, '@me:test', 'm.room.encrypted');
  for (const change of [{ device_id: 'TWO' }, { device_id: 7 }, { id: undefined }, { sent_at: 'now' }, { kind: 'open' }, { sent_at: Date.now() - ASK_TTL_MS - 1 }]) receive({ ...good, ...change });
  expect(listener).not.toHaveBeenCalled();
  receive({ ...good, holds_keys: 'yes', device_kind: '<b>toaster</b>' });
  expect(listener).toHaveBeenCalledExactlyOnceWith({ kind: 'ask', id: 'a1', deviceId: 'ONE', holdsKeys: false, deviceKind: 'other' });
});

it.each([
  ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1', 5, 'iphone'],
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15', 5, 'ipad'],
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15', 0, 'mac'],
  ['Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36', 5, 'android'],
  ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', 0, 'windows'],
  ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', 0, 'linux'],
  ['Node.js/22', 0, 'other'],
])('names the device behind %s', (userAgent, maxTouchPoints, kind) => { expect(deviceKind({ userAgent, maxTouchPoints })).toBe(kind); });
