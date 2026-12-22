import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createLiveSync } from './live-sync';

const SYNC = 'https://matrix.test/_matrix/client/v3/sync?timeout=30000&since=s1';
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** A server that answers only when told to. */
function setup() {
  const calls: { url: string; answer(): void }[] = [];
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    calls.push({ url: String(input), answer: () => resolve(new Response('{}')) });
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState }), view = new EventTarget();
  return { calls, page, view, sync: createLiveSync(fetch, page, view) };
}

it.each(['visibilitychange', 'pageshow', 'online', 'refresh'])('asks again after %s when the request under way went dead', async event => {
  const { calls, page, view, sync } = setup();
  const answer = sync.fetch(SYNC, { signal: new AbortController().signal });
  if (event === 'refresh') sync.refresh();
  else (event === 'visibilitychange' ? page : view).dispatchEvent(new Event(event));
  await vi.advanceTimersByTimeAsync(0);
  expect(calls.map(call => call.url)).toEqual([SYNC, SYNC]);
  calls[1]!.answer();
  expect((await answer).status).toBe(200);
});

it('leaves the request alone when the page is hidden', async () => {
  const { calls, page, sync } = setup();
  void sync.fetch(SYNC);
  page.visibilityState = 'hidden';
  page.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toHaveLength(1);
});

it('asks again by itself once the answer is overdue', async () => {
  const { calls, sync } = setup();
  void sync.fetch(SYNC);
  await vi.advanceTimersByTimeAsync(49_000);
  expect(calls).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(calls).toHaveLength(2);
});

it('never repeats a request that the SDK gave up, the first sync, or anything else', async () => {
  const { calls, sync } = setup();
  const given = new AbortController();
  const stopped = expect(sync.fetch(SYNC, { signal: given.signal })).rejects.toThrow('aborted');
  given.abort();
  await stopped;
  void sync.fetch('https://matrix.test/_matrix/client/v3/sync?timeout=0');
  void sync.fetch('https://matrix.test/_matrix/client/v3/rooms/a/send/b/c?timeout=1&since=s1', { method: 'PUT' });
  sync.refresh();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(calls).toHaveLength(3);
});

it('stops listening to the page', async () => {
  const { calls, view, sync } = setup();
  void sync.fetch(SYNC);
  sync.stop();
  view.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toHaveLength(1);
});
