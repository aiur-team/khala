// Keeps this page receiving. A phone that slept, or changed networks, can hold a live-update request (`/sync`) that
// will never be answered. Sending still works, so nothing looks wrong, and the SDK waits up to 110 seconds before it
// asks again. This asks again at once. The SDK sees one request: repeating it with the same `since` loses nothing.

type Fetch = typeof globalThis.fetch;
type WakeSource = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

const SYNC_PATH = /\/_matrix\/client\/[^/]+\/sync$/u;
/** The server answers within the request's own `timeout`; this is what a slow network may add. */
const ANSWER_GRACE_MS = 20_000;

/** The `timeout` of a request that waits for news; null for any other, such as the slow first one. */
function waitsFor(input: RequestInfo | URL): number | null {
  const url = new URL(input instanceof Request ? input.url : input);
  const timeout = Number(url.searchParams.get('timeout'));
  return SYNC_PATH.test(url.pathname) && url.searchParams.has('since') && timeout > 0 ? timeout : null;
}

export type LiveSync = Readonly<{
  fetch: Fetch;
  /** Asks again now, for a moment when news must not be missed. */
  refresh(): void;
  stop(): void;
}>;

export function createLiveSync(fetch: Fetch, page: (WakeSource & Pick<Document, 'visibilityState'>) | null = globalThis.document ?? null,
  view: WakeSource | null = globalThis.window ?? null): LiveSync {
  const waiting = new Set<AbortController>();
  const refresh = () => { for (const request of [...waiting]) request.abort(); };
  const shown = () => { if (page?.visibilityState === 'visible') refresh(); };
  page?.addEventListener('visibilitychange', shown);
  view?.addEventListener('pageshow', refresh);
  view?.addEventListener('online', refresh);
  return {
    async fetch(input, init) {
      const timeout = waitsFor(input);
      if (timeout === null) return fetch(input, init);
      for (;;) {
        const again = new AbortController();
        const late = setTimeout(() => again.abort(), timeout + ANSWER_GRACE_MS);
        waiting.add(again);
        try {
          return await fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, again.signal]) : again.signal });
        } catch (error) {
          if (!again.signal.aborted || init?.signal?.aborted) throw error;
        } finally {
          clearTimeout(late);
          waiting.delete(again);
        }
      }
    },
    refresh,
    stop() {
      page?.removeEventListener('visibilitychange', shown);
      view?.removeEventListener('pageshow', refresh);
      view?.removeEventListener('online', refresh);
    },
  };
}
