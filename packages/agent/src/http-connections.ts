import { proxyEnv } from './proxy';

type Dispatcher = { dispatch: unknown };
const DISPATCHER = Symbol.for('undici.globalDispatcher.2');

/**
 * Node 26 (undici 8) sends all fetches to one server over a single HTTP/2 connection, and holds back
 * every request with a body until the requests already running on it finish. A Matrix sync stays open for
 * 30 s, so each send, and each step of a join, waited up to 30 s. HTTP/1.1 gives each request its own connection.
 * ponytail: swaps Node's own global dispatcher, as Node has no option for it; drop this when undici stops holding them back.
 */
export async function useSeparateConnections(env: NodeJS.ProcessEnv = process.env, deps: {
  undici?: string | undefined; scope?: Record<symbol, unknown>; load?: () => Promise<unknown>;
} = {}): Promise<void> {
  if (!(Number.parseInt(deps.undici ?? process.versions.undici ?? '', 10) >= 8)) return;
  const scope = deps.scope ?? globalThis as unknown as Record<symbol, unknown>;
  try {
    // Node creates its dispatcher on the first fetch; a data: URL needs no network.
    await (deps.load ?? (() => fetch('data:,')))();
    const Agent = (scope[DISPATCHER] as Dispatcher).constructor as new (options: object) => Dispatcher;
    // The proxy agent reads the proxy from the environment, but not the loopback exception Khala adds.
    const noProxy = proxyEnv(env)?.NO_PROXY;
    const agent = new Agent({ allowH2: false, ...(noProxy ? { noProxy } : {}) });
    if (typeof agent.dispatch === 'function') scope[DISPATCHER] = agent;
  } catch { /* Slow sends are better than no Khala. */ }
}
