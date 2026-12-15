import http from 'node:http';
import { spawn } from 'node:child_process';

const LOOPBACK = 'localhost,127.0.0.1,::1';

/**
 * The proxy environment Khala should use, or null when no HTTP(S)_PROXY is set. Loopback is
 * always direct so a local Khala server keeps working behind a corporate proxy.
 */
export function proxyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv | null {
  const get = (name: string) => env[name] || env[name.toLowerCase()];
  if (!get('HTTP_PROXY') && !get('HTTPS_PROXY')) return null;
  const noProxy = [get('NO_PROXY'), LOOPBACK].filter(Boolean).join(',');
  return { ...env, NO_PROXY: noProxy, no_proxy: noProxy };
}

type ProxyApi = { setGlobalProxyFromEnv?: (env: NodeJS.ProcessEnv) => unknown };

/**
 * Node's fetch (and so matrix-js-sdk) ignores HTTP(S)_PROXY unless NODE_USE_ENV_PROXY=1 was set at
 * startup. Newer Node applies it at runtime; older Node gets one re-exec with the variable set.
 * Returns the child's exit code after a re-exec, otherwise undefined to continue in-process.
 */
export async function applyEnvProxy(env: NodeJS.ProcessEnv = process.env, deps: {
  api?: ProxyApi; reexec?: (env: NodeJS.ProcessEnv) => Promise<number>;
} = {}): Promise<number | undefined> {
  const proxied = proxyEnv(env);
  if (!proxied || env.NODE_USE_ENV_PROXY === '1') return undefined;
  const api = deps.api ?? http as ProxyApi;
  if (typeof api.setGlobalProxyFromEnv === 'function') {
    api.setGlobalProxyFromEnv(proxied);
    return undefined;
  }
  return (deps.reexec ?? reexec)({ ...proxied, NODE_USE_ENV_PROXY: '1' });
}

function reexec(env: NodeJS.ProcessEnv): Promise<number> {
  // Node 22 flags its env-proxy agent as experimental on stderr, which hooks would surface.
  const child = spawn(process.execPath, ['--disable-warning=UNDICI-EHPA', ...process.execArgv, ...process.argv.slice(1)], { env, stdio: 'inherit' });
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
  const forward = (signal: NodeJS.Signals) => { child.kill(signal); };
  for (const signal of signals) process.on(signal, forward);
  return new Promise(resolve => {
    child.once('error', () => resolve(1));
    child.once('exit', (code, signal) => {
      for (const name of signals) process.off(name, forward);
      resolve(code ?? (signal ? 128 + (signal === 'SIGINT' ? 2 : signal === 'SIGHUP' ? 1 : 15) : 1));
    });
  });
}
