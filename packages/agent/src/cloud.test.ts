import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import type { KhalaAgentClient } from './client';
import { bridgeFailure, parseCloudArgs, redact, runCloudServer } from './cloud';
import { createPlaceholderClient } from './mcp/main';
import { createKhalaTools } from './mcp/tools';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true }))); });
async function temp() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-cloud-'));
  directories.push(dir);
  return dir;
}
const link = 'https://khala.example/join/abcdefgh12345678';
const confirmUrl = 'https://khala.example/agent/confirm?joinId=j_secret_1';

it('parses commands, positional shortcuts, flags and JSON arguments', () => {
  expect(parseCloudArgs(['status'])).toEqual({ tool: 'status', args: {} });
  expect(parseCloudArgs(['join', link])).toEqual({ tool: 'join', args: { link } });
  expect(parseCloudArgs(['read', '--channel', 'GM', '--limit', '20', '--wait', '50', '--mentions-only'])).toEqual({ tool: 'read', args: { channel: 'GM', limit: 20, wait: 50, mentionsOnly: true } });
  expect(parseCloudArgs(['send', 'hello 42', '--channel', 'GM'])).toEqual({ tool: 'send', args: { text: 'hello 42', channel: 'GM' } });
  expect(parseCloudArgs(['set-mode', 'async', '--trigger', 'self', '--reason', 'done'])).toEqual({ tool: 'set_mode', args: { mode: 'async', trigger: 'self', reason: 'done' } });
  expect(parseCloudArgs(['event', '{"event":{"kind":"ci.passed","summary":"CI"}}'])).toEqual({ tool: 'event', args: { event: { kind: 'ci.passed', summary: 'CI' } } });
  expect(parseCloudArgs(['stop'])).toBe('stop');
  for (const bad of [[], ['mcp'], ['status', 'extra'], ['join', link, 'again'], ['event', '{bad'], ['status', '[1]']]) expect(parseCloudArgs(bad)).toBeNull();
});

it.each(['EPERM', 'EACCES'])('reports a denied local bridge socket (%s) without exposing the error message', code => {
  const result = bridgeFailure(Object.assign(new Error('private details'), { code }), '/tmp/khala/bridge.sock');
  expect(result).toMatchObject({ ok: false, error: 'socket_permission_denied', code, hint: expect.stringContaining('supported MCP transport') });
  expect(JSON.stringify(result)).not.toContain('private details');
});

it('redacts invites, confirmation links and credentials from log lines', () => {
  const line = `join ${link} confirm ${confirmUrl} {"pollSecret":"ps_1","accessToken":"syt_abc"} Authorization: Bearer xyz joinId=j_2`;
  const out = redact(line);
  for (const secret of ['abcdefgh12345678', 'j_secret_1', 'ps_1', 'syt_abc', 'xyz', 'j_2']) expect(out).not.toContain(secret);
  expect(out).toContain('[redacted-url]');
});

function call(socket: string, tool: string, args: Record<string, unknown> = {}): Promise<{ result: Record<string, unknown>; isError: boolean }> {
  return new Promise((resolve, reject) => {
    const connection = net.connect(socket, () => connection.end(JSON.stringify({ tool, args }) + '\n'));
    let text = '';
    connection.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('error', reject).on('close', () => resolve(JSON.parse(text)));
  });
}

it('keeps one session across calls through the real tool layer, privately, until stop', async () => {
  const dir = await temp();
  const socket = path.join(dir, 'bridge.sock');
  const client: KhalaAgentClient = { ...createPlaceholderClient(),
    join: vi.fn(async () => ({ state: 'awaiting_confirmation' as const, confirmUrl })),
    read: vi.fn(async () => ({ messages: [] })),
    close: vi.fn(async () => {}) };
  const start = vi.fn(() => ({ client, tools: createKhalaTools({ harness: 'codex', clientFor: () => client }) }));
  const lines: string[] = [];
  const serving = runCloudServer({ socket, start, log: line => lines.push(line) });
  await vi.waitFor(() => fs.stat(socket));
  expect((await fs.stat(socket)).mode & 0o777).toBe(0o600);
  expect(await call(socket, 'status')).toEqual({ result: { state: 'idle', unread: 0, listeningMode: 'sync' }, isError: false });
  expect(await call(socket, 'join', { link })).toEqual({ result: { state: 'awaiting_confirmation', confirmUrl }, isError: false });
  expect(await call(socket, 'read', { channel: 'GM', limit: 5 })).toEqual({ result: { messages: [] }, isError: false });
  expect(client.read).toHaveBeenCalledWith(5, undefined, 'GM');
  expect(await call(socket, 'send', { text: 'hi' })).toEqual({ result: { error: 'not_connected' }, isError: true });
  expect(await call(socket, 'read', { limit: 0 })).toMatchObject({ result: { error: 'invalid_params' }, isError: true });
  expect(start).toHaveBeenCalledOnce();
  // A second server for the same socket defers to the live one and never starts a session.
  const second = vi.fn(() => { throw new Error('second session started'); });
  expect(await runCloudServer({ socket, start: second })).toBe(false);
  expect(second).not.toHaveBeenCalled();
  expect(await call(socket, 'stop')).toEqual({ result: { stopped: true }, isError: false });
  expect(await serving).toBe(true);
  expect(client.close).toHaveBeenCalledOnce();
  await expect(fs.stat(socket)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(lines.join('')).not.toContain('j_secret_1');
});

const bin = fileURLToPath(new URL('../bin/khala.mjs', import.meta.url));
function cli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(codex_|https?_proxy|no_proxy|xdg_state_home)/iu.test(key)));
  return new Promise(resolve => execFile(process.execPath, [bin, 'cloud', ...args], { env: { ...clean, PATH: '', ...env }, timeout: 30_000 },
    (error, stdout, stderr) => resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr })));
}

it('auto-starts one persistent bridge per Codex thread, survives a restart with the same identity, and keeps secrets out of its log', async () => {
  const home = await temp();
  const env = { HOME: home, XDG_STATE_HOME: home, CODEX_HOME: path.join(home, '.codex'), CODEX_CI: '1', CODEX_ENVIRONMENT_ID: 'env-test', CODEX_THREAD_ID: 'thread-cloud-1' };
  const dir = path.join(home, 'khala/codex/thread-cloud-1');
  try {
    const first = await cli(['status'], env);
    expect(first.code, first.stderr).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({ state: 'idle', channels: [], idleWake: { state: 'unsupported_managed_cloud', remedy: expect.stringContaining('khala cloud read') } });
    const second = await cli(['status'], env);
    expect(JSON.parse(second.stdout)).toMatchObject({ state: 'idle' });
    // Unreachable test server: a network error with detail, never internal_error, and no invite in the log.
    const invite = 'https://127.0.0.1:1/join/abcdefgh12345678';
    const joined = await cli(['join', invite], env);
    expect(joined.code).toBe(1);
    expect(JSON.parse(joined.stdout)).toMatchObject({ error: 'network_error', detail: 'network' });
    const log = await fs.readFile(path.join(dir, 'bridge.log'), 'utf8');
    expect(log.match(/"bridge":"listening"/gu)).toHaveLength(1);
    expect(log).not.toContain('abcdefgh12345678');
    expect((await fs.stat(path.join(dir, 'bridge.log'))).mode & 0o777).toBe(0o600);
    expect(JSON.parse((await cli(['stop'], env)).stdout)).toEqual({ stopped: true });
    await vi.waitFor(async () => expect(JSON.parse(await fs.readFile(path.join(dir, 'status.json'), 'utf8'))).toMatchObject({ state: 'disconnected', detail: 'closed' }));
    const restarted = await cli(['status'], env);
    expect(JSON.parse(restarted.stdout)).toMatchObject({ state: 'idle' });
    expect((await fs.readFile(path.join(dir, 'bridge.log'), 'utf8')).match(/"bridge":"listening"/gu)).toHaveLength(2);
  } finally { await cli(['stop'], env); }
}, 90_000);

it('logs a socket path over the unix limit instead of internal_error, and shows it in bridge_unavailable', async () => {
  const home = path.join(await temp(), 'x'.repeat(90));
  const env = { HOME: home, XDG_STATE_HOME: home, CODEX_THREAD_ID: 'thread-long-1' };
  // The server itself: listen fails, it logs one fixed line and exits non-zero.
  expect((await cli(['serve'], env)).code).toBe(1);
  const log = await fs.readFile(path.join(home, 'khala/codex/thread-long-1/bridge.log'), 'utf8');
  expect(log).not.toContain('internal_error');
  expect(JSON.parse(log.trim().split('\n').at(-1)!)).toMatchObject({ ok: false, error: 'socket_path_too_long', length: expect.any(Number), hint: expect.stringContaining('XDG_STATE_HOME') });
  // The client names the cause too, whether its own connect or the server hit the limit.
  const result = await cli(['status'], env);
  expect(result.code).toBe(1);
  const out = JSON.parse(result.stdout) as { error: string; lastLog: string };
  expect(out).toMatchObject({ error: 'bridge_unavailable', reason: 'socket_path_too_long', remedy: expect.stringContaining('XDG_STATE_HOME') });
  expect(JSON.parse(out.lastLog)).toMatchObject({ error: 'socket_path_too_long' });
}, 60_000);

it('refuses without CODEX_THREAD_ID and names an unwritable state root', async () => {
  const home = await temp();
  const missing = await cli(['status'], { HOME: home, XDG_STATE_HOME: home });
  expect(missing.code).toBe(1);
  expect(JSON.parse(missing.stdout)).toMatchObject({ error: 'session_unknown' });
  if (process.platform === 'win32' || process.getuid?.() === 0) return;
  const locked = path.join(home, 'locked');
  await fs.mkdir(locked, { mode: 0o500 });
  try {
    const denied = await cli(['status'], { HOME: home, XDG_STATE_HOME: locked, CODEX_THREAD_ID: 'thread-1' });
    expect(denied.code).toBe(1);
    expect(JSON.parse(denied.stdout)).toMatchObject({ error: 'state_directory_not_writable', path: path.join(locked, 'khala'), retryWithApproval: true });
  } finally { await fs.chmod(locked, 0o700); }
}, 30_000);
