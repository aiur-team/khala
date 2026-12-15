import { execFile } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { applyEnvProxy, proxyEnv } from './proxy';

// The fake host resolves only through the proxy, like Codex Cloud's egress proxy.
const HOST = 'khala-proxy.test';
let target: http.Server;
let proxy: http.Server;
let proxyHits = 0;
const port = (server: http.Server) => (server.address() as AddressInfo).port;
beforeAll(async () => {
  target = http.createServer((_req, res) => res.end('reached')).listen(0, '127.0.0.1');
  proxy = http.createServer((req, res) => {
    proxyHits++;
    const url = new URL(req.url ?? '/');
    req.pipe(http.request({ host: '127.0.0.1', port: url.port, path: url.pathname, method: req.method, headers: req.headers, agent: false },
      upstream => { res.writeHead(upstream.statusCode ?? 502, upstream.headers); upstream.pipe(res); }));
  });
  proxy.on('connect', (req, socket) => {
    proxyHits++;
    const upstream = net.connect(Number(String(req.url).split(':')[1]), '127.0.0.1', () => { socket.write('HTTP/1.1 200 OK\r\n\r\n'); upstream.pipe(socket); socket.pipe(upstream); });
  });
  proxy.listen(0, '127.0.0.1');
  await Promise.all([target, proxy].map(server => new Promise(resolve => server.listening ? resolve(undefined) : server.once('listening', resolve))));
});
afterAll(() => { target.close(); proxy.close(); });

function fetchInChild(env: NodeJS.ProcessEnv): Promise<string> {
  const proxyModule = JSON.stringify(fileURLToPath(new URL('./proxy.ts', import.meta.url)));
  const code = `const { applyEnvProxy } = await import(${proxyModule});
const exit = await applyEnvProxy(); if (exit !== undefined) process.exit(exit);
console.log(await fetch('http://${HOST}:${port(target)}/').then(r => r.text(), e => 'ERR ' + (e.cause?.code ?? e.message)));`;
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(https?_proxy|no_proxy|node_use_env_proxy)$/iu.test(key)));
  return new Promise((resolve, reject) => execFile(process.execPath, ['--no-warnings', '--import', 'tsx', '--input-type=module', '-e', code],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...clean, ...env }, timeout: 15_000 },
    (error, stdout, stderr) => error ? reject(new Error(stderr || String(error))) : resolve(stdout.trim())));
}

it('reaches a proxy-only host when HTTPS_PROXY is set, on this Node version, with no extra flags', async () => {
  const proxyUrl = `http://127.0.0.1:${port(proxy)}`;
  expect(await fetchInChild({})).toMatch(/^ERR /u);
  const before = proxyHits;
  expect(await fetchInChild({ HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl })).toBe('reached');
  expect(proxyHits).toBeGreaterThan(before);
  expect(await fetchInChild({ http_proxy: proxyUrl })).toBe('reached');
}, 60_000);

it('honours NO_PROXY', async () => {
  const proxyUrl = `http://127.0.0.1:${port(proxy)}`;
  const before = proxyHits;
  expect(await fetchInChild({ HTTP_PROXY: proxyUrl, NO_PROXY: HOST })).toMatch(/^ERR /u);
  expect(proxyHits).toBe(before);
}, 60_000);

it('keeps loopback direct and leaves an unproxied environment alone', async () => {
  expect(proxyEnv({})).toBeNull();
  expect(proxyEnv({ HTTPS_PROXY: 'http://p:1', NO_PROXY: '.corp' })).toMatchObject({ NO_PROXY: '.corp,localhost,127.0.0.1,::1', no_proxy: '.corp,localhost,127.0.0.1,::1' });
  const setGlobalProxyFromEnv = vi.fn();
  const reexec = vi.fn(async () => 0);
  expect(await applyEnvProxy({}, { api: { setGlobalProxyFromEnv }, reexec })).toBeUndefined();
  expect(await applyEnvProxy({ HTTPS_PROXY: 'http://p:1', NODE_USE_ENV_PROXY: '1' }, { api: { setGlobalProxyFromEnv }, reexec })).toBeUndefined();
  expect(setGlobalProxyFromEnv).not.toHaveBeenCalled();
  expect(await applyEnvProxy({ HTTPS_PROXY: 'http://p:1' }, { api: {}, reexec })).toBe(0);
  expect(reexec).toHaveBeenCalledWith(expect.objectContaining({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://p:1' }));
});
