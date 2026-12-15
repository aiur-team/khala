import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as proc from '../harness/proc';
import { channelFiles, ensureStateDir, openSessionDir, writeStateFile } from '../state';
import { PassThrough, Readable, Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import main, { createPlaceholderClient, runMcpCommand, type ClientFactory } from './main';

const call = (name: string, threadId?: string, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
  name, arguments: args, ...(threadId === undefined ? {} : { _meta: { threadId } }),
} });
function streams(messages: unknown[]) {
  let text = '';
  return {
    input: Readable.from(messages.map(message => JSON.stringify(message) + '\n')),
    output: new Writable({ write(chunk, _encoding, done) { text += chunk.toString(); done(); } }),
    responses: () => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
  };
}

describe('MCP command lifecycle', () => {
  it('creates clients lazily once per session and closes all at EOF despite close rejection', async () => {
    const clients = [createPlaceholderClient(), createPlaceholderClient()];
    clients[0]!.close = vi.fn(async () => { throw new Error('close failed'); });
    clients[1]!.close = vi.fn(async () => {});
    const createClient = vi.fn(() => clients[createClient.mock.calls.length - 1]!);
    const io = streams([call('status', 'a'), call('status', 'b'), call('status', 'a')]);
    expect(await runMcpCommand(['--harness', 'codex'], { ...io, env: {}, createClient })).toBe(0);
    expect(createClient.mock.calls).toEqual([[{ harness: 'codex', sessionId: 'a', rejoinable: true }], [{ harness: 'codex', sessionId: 'b', rejoinable: true }]]);
    for (const client of clients) expect(client.close).toHaveBeenCalledTimes(1);
  });
  it('returns the placeholder results through the real server', async () => {
    const io = streams([call('send', 'a', { text: 'hello' }), call('status', 'a'), call('join', 'a', { link: 'https://example.com' }), call('read', 'a')]);
    expect(await runMcpCommand(['--harness', 'codex'], { ...io, env: {}, createClient: createPlaceholderClient })).toBe(0);
    expect(io.responses().map(response => response.result.structuredContent)).toEqual([
      { error: 'not_connected' }, { state: 'idle', unread: 0, listeningMode: 'sync' }, { error: 'link_unavailable' }, { error: 'not_connected' },
    ]);
  });
  it('never creates clients for absent or unsafe sessions', async () => {
    const io = streams([call('status'), call('status', '../x')]);
    const createClient = vi.fn(createPlaceholderClient);
    await runMcpCommand(['--harness', 'codex'], { ...io, env: {}, createClient });
    expect(createClient).not.toHaveBeenCalled();
    expect(io.responses().map(response => response.result.structuredContent)).toEqual([{ error: 'session_unknown', hint: 'Send the agent one message first, then retry.' }, { error: 'session_unknown', hint: 'Send the agent one message first, then retry.' }]);
  });
  it('rejects invalid harness before reading input', async () => {
    const input = new Readable({ read() { throw new Error('must not read'); } });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(await runMcpCommand(['--harness', '../bad'], { input, createClient: createPlaceholderClient })).toBe(2);
      expect(stderr).toHaveBeenCalledWith('khala: invalid --harness\n');
    } finally { stderr.mockRestore(); input.destroy(); }
  });
  it('closes clients on transport failure', async () => {
    const io = streams([call('status', 'a')]);
    const client = createPlaceholderClient();
    client.close = vi.fn(async () => {});
    const output = new Writable({ write(_chunk, _encoding, done) { done(new Error('write failed')); } });
    output.on('error', () => {});
    await expect(runMcpCommand([], { ...io, output, env: {}, createClient: () => client })).rejects.toThrow('write failed');
    expect(client.close).toHaveBeenCalledTimes(1);
  });
  it.each(['SIGTERM', 'SIGHUP'] as const)('exits on %s with stdin open after initializing a real session', async signal => {
    const stateHome = mkdtempSync(path.join(os.tmpdir(), 'khala-mcp-signal-'));
    const child = spawn(process.execPath, ['bin/khala.mjs', 'mcp', '--harness', 'claude'], {
      env: { ...process.env, XDG_STATE_HOME: stateHome, CLAUDE_CODE_SESSION_ID: 'signal-session' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    try {
      const reply = new Promise<string>((resolve, reject) => {
        let output = '';
        child.stdout.on('data', chunk => {
          output += chunk.toString();
          if (output.includes('\n')) resolve(output.trim());
        });
        child.once('error', reject);
      });
      const completed = (async () => {
        child.stdin.write(JSON.stringify(call('status')) + '\n');
        expect(JSON.parse(await reply).result.structuredContent).toEqual({ state: 'idle', unread: 0, listeningMode: 'sync', channels: [], idleWake: { driver: 'watcher', state: 'unavailable', reason: 'The Claude watcher is not armed.' } });
        expect(existsSync(path.join(stateHome, 'khala/claude/signal-session/status.json'))).toBe(true);
        child.kill(signal);
        expect(await closed).toEqual({ code: 0, signal: null });
      })();
      await Promise.race([completed, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('mcp_signal_timeout')), 4000);
      })]);
    } finally {
      if (timer) clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
      rmSync(stateHome, { recursive: true, force: true });
    }
  });
  it('keeps SDK console diagnostics off protocol stdout', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'khala-mcp-console-'));
    const preload = path.join(dir, 'diagnostic.cjs');
    writeFileSync(preload, "process.stdin.once('end', () => console.log('sdk-diagnostic'));\n");
    try {
      const result = spawnSync(process.execPath, ['bin/khala.mjs', 'mcp', '--harness', 'claude'], {
        env: { ...process.env, NODE_OPTIONS: `--require=${preload}`, XDG_STATE_HOME: dir, CLAUDE_CODE_SESSION_ID: 'console-diagnostic' }, encoding: 'utf8',
        input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n',
      });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).result.tools.map((tool: { name: string }) => tool.name))
        .toEqual(['join', 'status', 'read', 'send', 'leave', 'set_mode', 'event']);
      expect(result.stderr).toBe('sdk-diagnostic\n');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('exits after successful cleanup despite lingering SDK timers', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'khala-mcp-deadline-'));
    const preload = path.join(dir, 'deadline.cjs');
    writeFileSync(preload, "process.stdin.once('end', () => setInterval(() => {}, 60000));\n");
    try {
      const result = spawnSync(process.execPath, ['bin/khala.mjs', 'mcp', '--harness', 'claude'], {
        env: { ...process.env, NODE_OPTIONS: `--require=${preload}`, XDG_STATE_HOME: dir, CLAUDE_CODE_SESSION_ID: 'deadline' },
        encoding: 'utf8', input: JSON.stringify(call('status')) + '\n', timeout: 4000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).result.structuredContent).toEqual({ state: 'idle', unread: 0, listeningMode: 'sync', channels: [], idleWake: { driver: 'watcher', state: 'unavailable', reason: 'The Claude watcher is not armed.' } });
      expect(JSON.parse(readFileSync(path.join(dir, 'khala/claude/deadline/status.json'), 'utf8')).detail).toBe('closed');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it.each(['reject', 'timeout'])('exits nonzero when session cleanup fails: %s', mode => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'khala-mcp-cleanup-'));
    const preload = path.join(dir, 'cleanup.cjs');
    writeFileSync(preload, `
      const fs = require('node:fs/promises');
      const unlink = fs.unlink;
      let sessionRemovals = 0;
      fs.unlink = file => {
        if (String(file).endsWith('/session.json') && ++sessionRemovals === 2) {
          return ${mode === 'reject' ? "Promise.reject(new Error('sensitive-private-error'))" : "new Promise(() => {})"};
        }
        return unlink(file);
      };
    `);
    try {
      const result = spawnSync(process.execPath, ['bin/khala.mjs', 'mcp', '--harness', 'claude'], {
        env: { ...process.env, NODE_OPTIONS: `--require=${preload}`, XDG_STATE_HOME: dir, CLAUDE_CODE_SESSION_ID: 'failure' },
        encoding: 'utf8', input: JSON.stringify(call('status')) + '\n', timeout: 8000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toBe(`khala: cleanup_${mode === 'reject' ? 'failed' : 'timeout'}\n`);
      expect(result.stderr).not.toContain('sensitive-private-error');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 10_000);
  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('managed Codex Cloud over one-shot stdio: specific state error, unsupported wake, clean EOF', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'khala-mcp-cloud-'));
    const locked = path.join(home, 'locked');
    mkdirSync(locked, { mode: 0o500 });
    const env = { ...process.env, HOME: home, CODEX_HOME: path.join(home, '.codex'), PATH: '', CODEX_CI: '1', CODEX_ENVIRONMENT_ID: 'env-test', CODEX_THREAD_ID: 'thread-cloud' };
    const input = [{ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { ...call('status'), id: 2 }]
      .map(message => JSON.stringify(message) + '\n').join('');
    try {
      const denied = spawnSync(process.execPath, ['bin/khala.mjs', 'mcp', '--harness', 'codex'], { env: { ...env, XDG_STATE_HOME: locked }, encoding: 'utf8', input, timeout: 8000 });
      const responses = denied.stdout.trim().split('\n').map(line => JSON.parse(line));
      expect(responses.map(response => response.id)).toEqual([0, 1, 2]);
      expect(responses[1].result.tools).toHaveLength(7);
      expect(responses[2].result.structuredContent).toMatchObject({ error: 'state_directory_not_writable', path: path.join(locked, 'khala'), osCode: 'EACCES', retryWithApproval: true });
      expect(denied.stderr).toBe('');
      expect(denied.status).toBe(0);
      const ok = spawnSync(process.execPath, ['bin/khala.mjs', 'mcp', '--harness', 'codex'], { env: { ...env, XDG_STATE_HOME: home }, encoding: 'utf8', input, timeout: 8000 });
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.stderr).toBe('');
      expect(JSON.parse(ok.stdout.trim().split('\n')[2]!).result.structuredContent).toMatchObject({ state: 'idle', channels: [], idleWake: { state: 'unsupported_managed_cloud' } });
    } finally { chmodSync(locked, 0o700); rmSync(home, { recursive: true, force: true }); }
  }, 20_000);
  it('exports the C12 entry and serves the real client through the untouched bin', () => {
    expect(typeof main).toBe('function');
    const stateHome = mkdtempSync(path.join(os.tmpdir(), 'khala-mcp-main-'));
    try {
      const result = spawnSync(process.execPath, ['bin/khala.mjs', 'mcp', '--harness', 'codex'], {
        env: { ...process.env, HOME: stateHome, CODEX_HOME: path.join(stateHome, '.codex'), PATH: '', XDG_STATE_HOME: stateHome },
        encoding: 'utf8', input: JSON.stringify(call('status', 'a')) + '\n',
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout).result.structuredContent).toEqual({ state: 'idle', unread: 0, listeningMode: 'sync', channels: [], idleWake: { driver: 'queue', state: 'unavailable', reason: 'Khala is not installed for codex; run khala install codex.', remedy: 'khala install codex' } });
    } finally { rmSync(stateHome, { recursive: true, force: true }); }
  });
});

it('forwards leave through the real CLI wrapper', () => {
  const stateHome = mkdtempSync(path.join(os.tmpdir(), 'khala-leave-cli-'));
  try {
    const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../../bin/khala.mjs'), 'mcp', '--harness', 'claude'], {
      cwd: path.resolve(import.meta.dirname, '../../../..'),
      env: { ...process.env, XDG_STATE_HOME: stateHome, CLAUDE_CODE_SESSION_ID: 'leave-cli' },
      input: JSON.stringify(call('leave', undefined, { channel: 'A' })) + '\n', encoding: 'utf8', timeout: 10_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).result.structuredContent).toEqual({ error: 'channel_unknown', channels: [] });
  } finally { rmSync(stateHome, { recursive: true, force: true }); }
});

it.each(['codex', 'claude', 'copilot'] as const)('creates the %s startup client without input and reuses it', async harness => {
  const input = new PassThrough();
  const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const controller = new AbortController();
  const client = createPlaceholderClient();
  client.close = vi.fn(async () => {});
  const createClient = vi.fn(() => client);
  const env = harness === 'codex' ? { CODEX_THREAD_ID: 'resume' }
    : harness === 'claude' ? { CLAUDE_CODE_SESSION_ID: 'resume' } : { COPILOT_AGENT_SESSION_ID: 'resume' };
  const running = runMcpCommand(['--harness', harness], { input, output, signal: controller.signal, createClient, env });
  try {
    await vi.waitFor(() => expect(createClient).toHaveBeenCalledOnce());
    expect(createClient).toHaveBeenCalledExactlyOnceWith({ harness, sessionId: 'resume', rejoinable: true });
    input.end(JSON.stringify(call('status', 'resume')) + '\n');
    await running;
    expect(createClient).toHaveBeenCalledOnce();
    expect(client.close).toHaveBeenCalledOnce();
  } finally { input.end(); await running; output.destroy(); }
});

it.each([undefined, '/work/project'])('skips Cursor startup restore for workspace %s but creates clients on tool calls', async workspace => {
  const input = new PassThrough();
  const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const client = createPlaceholderClient();
  client.close = vi.fn(async () => {});
  const createClient = vi.fn<(input: { harness: string; sessionId: string }) => typeof client>(() => client);
  const env = workspace === undefined ? {} : { KHALA_CURSOR_WORKSPACE: workspace };
  const running = runMcpCommand(['--harness', 'cursor'], { input, output, createClient, env });
  expect(createClient).not.toHaveBeenCalled();
  input.end(JSON.stringify(call('status', undefined)) + '\n');
  await running;
  expect(createClient).toHaveBeenCalledOnce();
  expect(createClient.mock.calls[0]![0]).toMatchObject({ harness: 'cursor' });
  expect(client.close).toHaveBeenCalledOnce();
  output.destroy();
});

it.each(['generic', 'cline'])('routes %s MCP requests through the resolved environment session', async harness => {
  const client = createPlaceholderClient();
  client.status = vi.fn(async () => ({ state: 'connected', unread: 0, you: 'kevin-Agent', listeningMode: 'async' as const }));
  client.read = vi.fn(async () => ({ you: 'kevin-Agent', messages: [] }));
  client.close = vi.fn(async () => {});
  const createClient = vi.fn(() => client);
  const io = streams([call('read', 'ignored'), call('status')]);
  expect(await runMcpCommand(['--harness', harness], { ...io, env: { KHALA_SESSION_ID: 'stable' }, createClient })).toBe(0);
  expect(createClient).toHaveBeenCalledExactlyOnceWith({ harness, sessionId: 'stable', rejoinable: true });
  expect(io.responses().map(response => response.result.structuredContent.you)).toEqual(['kevin-Agent', 'kevin-Agent']);
  expect(client.close).toHaveBeenCalledOnce();
});

it('restores only the latest authorized Codex session in this workspace before input without guessing tool identity', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'khala-daemon-restore-'));
  const env = { XDG_STATE_HOME: root, PWD: process.cwd() };
  for (const [id, workspace] of [['first', process.cwd()], ['second', process.cwd()], ['other', '/other']] as const) {
    const files = await openSessionDir('codex', id, env);
    const nested = channelFiles(files, '!room:local');
    await ensureStateDir(nested.dir);
    await writeStateFile(nested.dir, 'channel.json', { roomId: '!room:local' });
    await writeStateFile(nested.dir, 'resume.json', { workspace });
    const time = new Date(id === 'first' ? '2026-10-05T10:00:00Z' : '2026-10-06T10:00:00Z');
    await (await import('node:fs/promises')).utimes(path.join(nested.dir, 'resume.json'), time, time);
  }
  const input = new PassThrough();
  const output = new PassThrough();
  const createClient = vi.fn<ClientFactory>(createPlaceholderClient);
  const running = runMcpCommand(['--harness', 'codex'], { env, input, output, createClient });
  try {
    await vi.waitFor(() => expect(createClient).toHaveBeenCalledOnce());
    expect(createClient.mock.calls.map(([session]) => session.sessionId)).toEqual(['second']);
    input.end(JSON.stringify(call('status')) + '\n' + JSON.stringify(call('status', 'second')) + '\n');
    await running;
    expect(createClient).toHaveBeenCalledOnce();
    expect(output.read().toString()).toContain('session_unknown');
  } finally {
    input.end(); await running; output.destroy(); rmSync(root, { recursive: true, force: true });
  }
});

it('creates the explicit resumed Antigravity client before input and keeps tool metadata authoritative', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const createClient = vi.fn<ClientFactory>(createPlaceholderClient);
  const read = vi.spyOn(proc, 'readProcess').mockImplementation(async pid => ({ pid,
    ppid: pid === process.pid ? 200 : pid === 200 ? 100 : 0, startTime: '1',
    command: pid === 100 ? 'agy' : 'language_server',
  }));
  const args = vi.spyOn(proc, 'readProcessArguments').mockResolvedValue(['agy', '--conversation', 'resume']);
  const running = runMcpCommand(['--harness', 'antigravity'], { env: {}, input, output, createClient });
  try {
    await vi.waitFor(() => expect(createClient).toHaveBeenCalledOnce());
    expect(createClient).toHaveBeenCalledWith({ harness: 'antigravity', sessionId: 'resume', rejoinable: true });
    input.end(JSON.stringify({ ...call('status'), params: { name: 'status', arguments: {},
      _meta: { 'antigravity.google/conversation_id': 'different' } } }) + '\n');
    await running;
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(createClient).toHaveBeenLastCalledWith({ harness: 'antigravity', sessionId: 'different', rejoinable: true });
  } finally {
    input.end(); await running; output.destroy(); read.mockRestore(); args.mockRestore();
  }
});

it('restores OpenCode from late hooks and reuses clients until EOF without tool calls', async () => {
  vi.useFakeTimers();
  const resolve = vi.spyOn(await import('./session-id'), 'resolveSession');
  resolve.mockResolvedValue(null);
  const client = createPlaceholderClient();
  client.close = vi.fn(async () => {});
  const createClient = vi.fn(() => client);
  const input = new PassThrough(), output = new PassThrough();
  const running = runMcpCommand(['--harness', 'opencode'], { env: {}, input, output, createClient });
  try {
    await vi.advanceTimersByTimeAsync(2_000);
    expect(createClient).not.toHaveBeenCalled();
    resolve.mockRejectedValueOnce(new Error('mapping unavailable'));
    await vi.advanceTimersByTimeAsync(1_000);
    resolve.mockResolvedValue({ sessionId: 'ses_resumed', rejoinable: true });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(createClient).toHaveBeenCalledExactlyOnceWith({ harness: 'opencode', sessionId: 'ses_resumed', rejoinable: true });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(createClient).toHaveBeenCalledOnce();
    let release!: (session: { sessionId: string; rejoinable: boolean }) => void;
    resolve.mockImplementationOnce(() => new Promise(done => { release = done; }));
    const beforePending = resolve.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(resolve).toHaveBeenCalledTimes(beforePending + 1);
    input.end();
    await vi.advanceTimersByTimeAsync(0);
    release({ sessionId: 'ses_too_late', rejoinable: true });
    await running;
    expect(createClient).toHaveBeenCalledOnce();
    const calls = resolve.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(resolve).toHaveBeenCalledTimes(calls);
    expect(client.close).toHaveBeenCalledOnce();
  } finally {
    input.end(); await running; output.destroy(); resolve.mockRestore(); vi.useRealTimers();
  }
});
