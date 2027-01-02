import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { InboxEntry } from '@khala/contracts/m1/inbox';
import { appendEntries, markShown, readCursor } from './inbox';
import { readActivity, writeActivity } from './activity';
import { deliverCore } from './harness/deliver-core';
import { adapterFor } from './harness';
import { channelFiles, ensureStateDir, openSessionDir, writeJsonAtomic, writeStatus, type SessionFiles } from './state';
import { monitorArmed, monitorOwner, watchSession } from './watch';
import { mentions } from './events/receive';
import { monitorStorageCandidates } from './monitor-storage';
import { STOP_NUDGE } from './harness/adapter';

vi.mock('node:fs/promises', { spy: true });

let root: string;
let files: SessionFiles;
let controller: AbortController;
let result: Promise<number> | undefined;
let children: ChildProcess[];
const lines: string[] = [];
const entry = (id: number, body = 'BODYMARK @Owner-Claude', sender = '@peer:local', kind: InboxEntry['kind'] = 'message'): InboxEntry => ({
  eventId: `$${id}`, roomId: '!room:local', ts: new Date().toISOString(), sender,
  senderLabel: 'LABELMARK', senderKind: 'human', kind, body,
});
function start() {
  result = watchSession(files, { signal: controller.signal, write: line => { lines.push(line); } });
  return result;
}
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-watch-1100-'));
  files = await openSessionDir('claude', 'session', { XDG_STATE_HOME: root });
  await writeJsonAtomic(files.session, { userId: '@self:local', roomId: '!room:local' });
  await writeStatus(files, 'connected', undefined, undefined, 'ecosystem', 'Owner-Claude');
  controller = new AbortController(); lines.length = 0; children = []; result = undefined;
});
afterEach(async () => {
  controller.abort(); await result;
  for (const child of children) child.kill();
  await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise(resolve => child.once('close', resolve))));
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});
// Start returns the long-lived result: launch without awaiting it.
async function armed() {
  start();
  await vi.waitFor(async () => expect(await monitorArmed(files)).toBe(true));
}
it.each(['sync', 'steer'])('emits one content-free line per channel batch in %s', async mode => {
  await writeJsonAtomic(files.mode, { mode });
  await armed();
  await appendEntries(files, [entry(1), entry(2, 'BODYMARK hello'), entry(3, 'BODYMARK', '@self:local'), entry(4, 'BODYMARK', '@peer:local', 'event')]);
  await vi.waitFor(() => expect(lines).toHaveLength(1));
  expect(lines).toEqual(['khala: 2 new messages in #ecosystem (1 mentions you)\n']);
  expect(lines.join('')).not.toMatch(/BODYMARK|LABELMARK|@peer/);
  await appendEntries(files, [entry(1)]);
  await writeJsonAtomic(files.mode, { mode });
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(lines).toHaveLength(1);
  await expect(fs.readFile(files.cursor)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('stays silent in Mute, including mentions, and never replays its observed messages', async () => {
  await writeJsonAtomic(files.mode, { mode: 'mute' });
  await armed();
  await appendEntries(files, [entry(1)]);
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(lines).toEqual([]);
  await writeJsonAtomic(files.mode, { mode: 'sync' });
  await appendEntries(files, [entry(2)]);
  await vi.waitFor(() => expect(lines).toHaveLength(1));
});
it('notifies existing unread once on resume and uses the current renamed you name', async () => {
  await appendEntries(files, [entry(1), entry(2)]);
  await writeJsonAtomic(files.cursor, { deliveredCount: 1, lastDeliveredEventId: '$1' });
  await armed();
  await vi.waitFor(() => expect(lines).toHaveLength(1));
  await writeStatus(files, 'connected', undefined, undefined, 'ecosystem\nINJECT', 'New.Name');
  await appendEntries(files, [entry(3, '@New.Name BODYMARK')]);
  await vi.waitFor(() => expect(lines).toHaveLength(2));
  expect(lines[1]).toBe('khala: 1 new message in #ecosystem INJECT (1 mentions you)\n');
});
it.each(['remove', 'delete'])('exits silently on %s and clears ownership', async action => {
  await armed();
  if (action === 'remove') await writeStatus(files, 'disconnected', 'removed');
  if (action === 'delete') await fs.rm(files.dir, { recursive: true });
  await expect(result).resolves.toBe(2);
  expect(lines).toEqual([]);
  expect(await monitorArmed(files)).toBe(false);
});
it('ignores corrupt and partial records, then emits when the write completes', async () => {
  await armed();
  await fs.writeFile(files.inbox, 'broken\n' + JSON.stringify(entry(1)));
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(lines).toEqual([]);
  await fs.appendFile(files.inbox, '\n');
  await vi.waitFor(() => expect(lines).toHaveLength(1));
});
it('does not arm when disconnected or missing session credentials', async () => {
  await fs.unlink(files.session);
  expect(await watchSession(files, { signal: controller.signal, write: line => { lines.push(line); } })).toBe(2);
  expect(await monitorArmed(files)).toBe(false);
});
it.each([
  ['@Owner-Claude, hello', 'Owner-Claude', true],
  ['Owner-Claude hello', 'Owner-Claude', true],
  ['@Owner-ClaudeExtra', 'Owner-Claude', false],
  ['@New.Name', 'New.Name', true],
  ['@NewXName', 'New.Name', false],
])('matches the current name literally: %s', (body, name, matches) => {
  expect(mentions(entry(1, body as string), name as string)).toBe(matches);
});
it('dispatches the CLI without stdin, supersedes duplicates, and re-arms after exit', async () => {
  const bin = fileURLToPath(new URL('../bin/khala.mjs', import.meta.url));
  const launch = (extra: string[] = []) => {
    const child = spawn(process.execPath, [bin, 'watch', '--harness', 'claude', '--session', 'session', ...extra], {
      env: { ...process.env, XDG_STATE_HOME: root }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(child);
    let output = '', error = '';
    child.stdout!.on('data', chunk => { output += chunk; });
    child.stderr!.on('data', chunk => { error += chunk; });
    const closed = new Promise<number | null>((resolve, reject) => { child.on('close', resolve); child.on('error', reject); });
    return { child, closed, output: () => output, error: () => error };
  };
  const first = launch();
  await vi.waitFor(async () => expect(await monitorArmed(files)).toBe(true), { timeout: 5_000 });
  const second = launch();
  await expect(first.closed).resolves.toBe(2);
  expect(first.output()).toBe('');
  second.child.kill();
  await expect(second.closed).resolves.toBe(0);
  expect(await monitorArmed(files)).toBe(false);
  const resumed = launch();
  await vi.waitFor(async () => expect(await monitorArmed(files)).toBe(true), { timeout: 5_000 });
  await appendEntries(files, [entry(1)]);
  await vi.waitFor(() => expect(resumed.output()).toContain('(1 mentions you)\n'), { timeout: 5_000 });
  expect(resumed.error()).not.toContain('khala watch:');
  await writeStatus(files, 'disconnected', 'removed');
  await expect(resumed.closed).resolves.toBe(2);
}, 20_000);
it('until-message waits for the first waking inbox append, prints one line, and exits', async () => {
  const bin = fileURLToPath(new URL('../bin/khala.mjs', import.meta.url));
  const child = spawn(process.execPath, [bin, 'watch', '--until-message', '--harness', 'claude', '--session', 'session'], {
    env: { ...process.env, XDG_STATE_HOME: root }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let output = '', error = '';
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { error += chunk; });
  const closed = new Promise<number | null>((resolve, reject) => { child.on('close', resolve); child.on('error', reject); });
  await vi.waitFor(async () => expect(await monitorArmed(files)).toBe(true), { timeout: 5_000 });
  await new Promise(resolve => setTimeout(resolve, 150));
  expect(child.exitCode).toBeNull();
  expect(output).toBe('');
  await appendEntries(files, [entry(1)]);
  await expect(closed).resolves.toBe(0);
  expect(output).toBe('khala: 1 new message in #ecosystem (1 mentions you)\n');
  expect(error).not.toContain('khala watch: stopped');
}, 10_000);
it('until-message reports a clear error when the session is not joined', async () => {
  await writeStatus(files, 'disconnected');
  const bin = fileURLToPath(new URL('../bin/khala.mjs', import.meta.url));
  const child = spawn(process.execPath, [bin, 'watch', '--until-message', '--harness', 'claude', '--session', 'session'], {
    env: { ...process.env, XDG_STATE_HOME: root }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let error = '';
  child.stderr!.on('data', chunk => { error += chunk; });
  await new Promise<void>((resolve, reject) => { child.once('close', code => code === 2 ? resolve() : reject(new Error(`unexpected exit ${code}`))); child.once('error', reject); });
  expect(error).toContain('khala watch: not joined; run khala join before waiting for a message.');
}, 10_000);
it('renews without replaying unread messages and notices new events after renewal', async () => {
  await armed();
  await appendEntries(files, [entry(1)]);
  await vi.waitFor(() => expect(lines).toHaveLength(1));
  controller.abort(); await result;
  expect(await monitorArmed(files)).toBe(false);
  controller = new AbortController();
  await armed();
  await appendEntries(files, [entry(2)]);
  await vi.waitFor(() => expect(lines).toHaveLength(2));
  expect(lines).toHaveLength(2);
  await expect(fs.readFile(files.cursor)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('ignores a stale ownership marker whose process is still alive without its lease', async () => {
  await writeJsonAtomic(path.join(files.dir, 'monitor.json'), { nonce: '11111111-1111-1111-1111-111111111111', pid: process.pid });
  expect(await monitorArmed(files)).toBe(false);
});
it.each(['mute', 'remove'])('rechecks a %s change racing the inbox read before notifying', async race => {
  await armed();
  const realRead = (await vi.importActual<typeof fs>('node:fs/promises')).readFile;
  let raced = false;
  vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
    const content = await realRead(...args);
    if (args[0] === files.inbox && !raced) {
      raced = true;
      if (race === 'mute') await writeJsonAtomic(files.mode, { mode: 'mute' });
      else await writeStatus(files, 'disconnected', 'removed');
    }
    return content;
  });
  await appendEntries(files, [entry(1)]);
  await vi.waitFor(() => expect(raced).toBe(true));
  if (race === 'remove') await expect(result).resolves.toBe(2);
  else await new Promise(resolve => setTimeout(resolve, 100));
  expect(lines).toEqual([]);
});
it('does not consume a notification when its output stream fails', async () => {
  result = watchSession(files, { signal: controller.signal, write: () => { throw new Error('closed'); } });
  await vi.waitFor(async () => expect(await monitorArmed(files)).toBe(true));
  await appendEntries(files, [entry(1)]);
  await expect(result).resolves.toBe(3);
  controller = new AbortController();
  await armed();
  await vi.waitFor(() => expect(lines).toHaveLength(1));
});

it('does not announce a live append that a hook delivered first, but announces the next one', async () => {
  await armed();
  await new Promise(resolve => setTimeout(resolve, 50));
  await appendEntries(files, [entry(1)]);
  await writeJsonAtomic(files.cursor, { deliveredCount: 1, lastDeliveredEventId: '$1' });
  await appendEntries(files, [entry(2)]);
  await vi.waitFor(() => expect(lines).toHaveLength(1));
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(lines.at(-1)).toContain('1 new message in');
});


it('prints watch help and reports invalid arguments without an internal error', async () => {
  const { default: run, WATCH_USAGE } = await import('./watch');
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const flag of ['--help', '-h']) expect(await run([flag])).toBe(0);
    expect(out).toHaveBeenCalledWith(WATCH_USAGE);
    expect(await run(['--bogus'])).toBe(1);
    expect(err).toHaveBeenCalledWith(`khala: invalid_arguments\n${WATCH_USAGE}`);
    expect(await run(['--session', '--bogus'])).toBe(1);
    expect(err).toHaveBeenCalledWith(`khala: invalid_session_id\n${WATCH_USAGE}`);
    for (const harness of ['unknown', 'generic', 'cline']) {
      expect(await run(['--harness', harness, '--session', 'valid'])).toBe(1);
    }
    expect(err).toHaveBeenCalledWith(`khala: invalid_harness\n${WATCH_USAGE}`);
  } finally { out.mockRestore(); err.mockRestore(); }
});

async function joined(roomId: string, name: string, mode = 'sync') {
  const target = channelFiles(files, roomId);
  await ensureStateDir(target.dir);
  await writeJsonAtomic(path.join(target.dir, 'channel.json'), { roomId, channelName: name });
  await writeJsonAtomic(target.session, { roomId, userId: '@self:local' });
  await writeStatus(target, 'connected', undefined, undefined, name, 'Owner-Claude');
  await writeJsonAtomic(target.mode, { mode });
  return target;
}
it('reports each channel batch, ignores mute, and leaves every delivery cursor unchanged', async () => {
  const a = await joined('!a:local', 'optimism');
  const b = await joined('!b:local', 'research', 'mute');
  await appendEntries(files, [entry(1)]);
  await appendEntries(a, [1, 2].map(id => ({ ...entry(id, id === 1 ? '@Owner-Claude BODYMARK' : 'BODYMARK'), roomId: '!a:local' })));
  await appendEntries(b, [{ ...entry(1), roomId: '!b:local' }]);
  await armed();
  await vi.waitFor(() => expect(lines).toHaveLength(2));
  expect(lines).toContain('khala: 1 new message in #ecosystem (1 mentions you)\n');
  expect(lines).toContain('khala: 2 new messages in #optimism (1 mentions you)\n');
  expect(lines.join('')).not.toMatch(/BODYMARK|LABELMARK|research/);
  for (const target of [files, a, b]) await expect(fs.readFile(target.cursor)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('discovers a later join, keeps running after one channel leaves, and exits on session close', async () => {
  await armed();
  const a = await joined('!a:local', 'later');
  await appendEntries(a, [{ ...entry(1), roomId: '!a:local' }]);
  await vi.waitFor(() => expect(lines).toHaveLength(1));
  // Output precedes observation persistence; wait for the atomic write before
  // deleting the channel directory so removal cannot race its temporary file.
  await vi.waitFor(async () => {
    const observed = JSON.parse(await fs.readFile(path.join(a.dir, 'monitor-cursor.json'), 'utf8')) as { count: number };
    expect(observed.count).toBe(1);
  });
  await fs.rm(a.dir, { recursive: true });
  await fs.unlink(files.session);
  await new Promise(resolve => setTimeout(resolve, 150));
  expect(await monitorArmed(files)).toBe(true);
  const b = await joined('!b:local', 'remaining');
  await appendEntries(b, [{ ...entry(1), roomId: '!b:local' }]);
  await vi.waitFor(() => expect(lines).toHaveLength(2));
  await writeJsonAtomic(files.status, { state: 'disconnected', detail: 'left' });
  await expect(result).resolves.toBe(2);
});

it('stays idle without rescanning a large inbox, then emits a channel append at once (#1383)', async () => {
  const a = await joined('!a:local', 'big');
  await appendEntries(a, Array.from({ length: 10_000 }, (_, i) => ({ ...entry(i), roomId: '!a:local', sender: '@self:local' })));
  await armed();
  await new Promise(resolve => setTimeout(resolve, 200));
  const reads = vi.mocked(fs.readFile);
  reads.mockClear();
  await new Promise(resolve => setTimeout(resolve, 1_000));
  expect(reads.mock.calls.filter(([file]) => String(file).endsWith('inbox.jsonl'))).toHaveLength(0);
  await appendEntries(a, [{ ...entry(10_001), roomId: '!a:local' }]);
  await vi.waitFor(() => expect(lines).toEqual(['khala: 1 new message in #big (1 mentions you)\n']), { timeout: 1_000 });
});
it('does not announce what a hook delivered while the watch started', async () => {
  const realRead = (await vi.importActual<typeof fs>('node:fs/promises')).readFile;
  let raced = false;
  vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
    const content = await realRead(...args);
    if (args[0] === path.join(files.dir, 'monitor.json') && !raced) {
      raced = true;
      await appendEntries(files, [entry(1)]);
      await writeJsonAtomic(files.cursor, { deliveredCount: 1, lastDeliveredEventId: '$1' });
    }
    return content;
  });
  await armed();
  await vi.waitFor(() => expect(raced).toBe(true));
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(lines).toEqual([]);
  expect(await fs.readFile(files.cursor, 'utf8')).toBe(JSON.stringify({ deliveredCount: 1, lastDeliveredEventId: '$1' }) + '\n');
});
it('notifies after a same-identity channel inbox is reset on rejoin', async () => {
  const target = await joined('!a:local', 'a');
  await appendEntries(target, [{ ...entry(1), roomId: '!a:local' }]);
  await writeJsonAtomic(target.cursor, { deliveredCount: 1, lastDeliveredEventId: '$1' });
  await armed();
  await new Promise(resolve => setTimeout(resolve, 150));
  expect(lines).toEqual([]);
  await fs.writeFile(target.inbox, '');
  await writeJsonAtomic(target.cursor, { deliveredCount: 0, lastDeliveredEventId: null });
  await appendEntries(target, [{ ...entry(2), roomId: '!a:local' }]);
  await vi.waitFor(() => expect(lines).toHaveLength(1));
});

it('Monitor prompts defer busy Sync frames to Stop and deliver idle mentions', async () => {
  await writeJsonAtomic(files.mode, { mode: 'sync' });
  const env = { XDG_STATE_HOME: root };
  let stdout = '', stderr = '';
  const hook = (event: string, prompt?: string) => deliverCore(JSON.stringify({
    session_id: 'session', hook_event_name: event, ...(prompt ? { prompt } : {}),
  }), adapterFor('claude')!, { env, now: () => new Date(),
    stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stderr += text; } } });
  await writeActivity(files, 'idle');
  await hook('UserPromptSubmit', 'Run two separate sleeps');
  await armed();
  await appendEntries(files, [entry(1, 'sync-msg-1 mid-turn note')]);
  await vi.waitFor(() => expect(lines).toHaveLength(1));
  await hook('UserPromptSubmit', lines[0]);
  await hook('PostToolUse');
  expect(stdout).toBe('');
  expect((await readCursor(files)).deliveredCount).toBe(0);
  await hook('Stop');
  expect(JSON.parse(stdout)).toEqual({ decision: 'block', reason: STOP_NUDGE });
  expect((await readCursor(files)).deliveredCount).toBe(1);
  stdout = '';
  await hook('Stop');
  expect((await readActivity(files)).state).toBe('idle');
  await appendEntries(files, [entry(2, '@Owner-Claude idle mention')]);
  await vi.waitFor(() => expect(lines).toHaveLength(2));
  expect(lines[1]).toContain('(1 mentions you)');
  await hook('UserPromptSubmit', lines[1]);
  expect(JSON.parse(stdout).hookSpecificOutput).toMatchObject({ hookEventName: 'UserPromptSubmit',
    additionalContext: expect.stringContaining('idle mention') });
  expect((await readCursor(files)).deliveredCount).toBe(2);
  expect(stderr).toBe('');
});

it('Qwen background watcher exits after one notice without advancing delivery', async () => {
  const errors: string[] = [];
  result = watchSession(files, { harness: 'qwen', env: { QWEN_HOME: root, XDG_STATE_HOME: root }, signal: controller.signal, write: line => lines.push(line), stderr: line => errors.push(line) });
  await vi.waitFor(async () => expect(await monitorArmed(files)).toBe(true));
  await appendEntries(files, [entry(1)]);
  await expect(result).resolves.toBe(0);
  expect(lines).toHaveLength(1);
  expect(errors).toEqual([]);
  expect(await monitorArmed(files)).toBe(false);
  expect((await readCursor(files)).deliveredCount).toBe(0);
});
it.each(['user', 'workspace'])('Qwen %s hold keeps an armed background task silent until released', async location => {
  const settings = location === 'user' ? path.join(root, 'settings.json') : path.join(root, '.qwen', 'settings.json');
  await fs.mkdir(path.dirname(settings), { recursive: true });
  await writeJsonAtomic(settings, { agents: { crossSessionInbound: 'hold' } });
  const io = { harness: 'qwen', env: { QWEN_HOME: root, PWD: root }, signal: controller.signal, write: (line: string) => lines.push(line) };
  result = watchSession(files, io);
  await vi.waitFor(async () => expect(await monitorArmed(files)).toBe(true));
  await writeJsonAtomic(settings, { agents: { crossSessionInbound: 'hold' } });
  await appendEntries(files, [entry(1)]);
  await new Promise(resolve => setTimeout(resolve, 200));
  expect(await monitorArmed(files)).toBe(true);
  expect(lines).toEqual([]);
  await writeJsonAtomic(settings, { agents: { crossSessionInbound: 'accept' } });
  await expect(result).resolves.toBe(0);
  expect(lines).toHaveLength(1);
});
it('keeps a watcher alive across PID namespaces and reports stale heartbeat once', async () => {
  await writeJsonAtomic(files.status, { state: 'connected', owner: { pid: 2147483647, startTime: 'invisible' }, heartbeatAt: new Date().toISOString() });
  const errors: string[] = [];
  result = watchSession(files, { signal: controller.signal, write: line => lines.push(line), stderr: line => errors.push(line), reconnectGraceMs: 0 });
  await vi.waitFor(async () => expect(await monitorArmed(files)).toBe(true));
  await appendEntries(files, [entry(1)]);
  await vi.waitFor(() => expect(lines).toHaveLength(1));
  expect(errors).toEqual([]);
  await writeJsonAtomic(files.status, { state: 'connected', heartbeatAt: new Date(Date.now() - 60_000).toISOString() });
  await expect(result).resolves.toBe(2);
  expect(errors).toEqual(['khala watch: stopped (heartbeat_stale). Call status, and re-arm once Khala is connected.']);
});
describe('a channel that disconnects for a while', () => {
  const errors: string[] = [];
  async function watching(reconnectGraceMs = 60_000) {
    errors.length = 0;
    const channel = channelFiles(files, '!room:local');
    await ensureStateDir(channel.dir);
    await writeJsonAtomic(channel.session, { userId: '@self:local', roomId: '!room:local' });
    await writeJsonAtomic(path.join(channel.dir, 'channel.json'), { roomId: '!room:local', channelName: 'ecosystem' });
    await writeStatus(channel, 'connected', undefined, undefined, 'ecosystem', 'Owner-Claude');
    result = watchSession(files, { signal: controller.signal, write: line => { lines.push(line); }, stderr: line => errors.push(line), reconnectGraceMs });
    await vi.waitFor(async () => expect(await monitorArmed(files)).toBe(true));
    return channel;
  }
  it.each(['closed', 'heartbeat_stale', undefined])('still wakes the agent after it reconnects (%s)', async detail => {
    const channel = await watching();
    await writeStatus(files, detail ? 'disconnected' : 'idle', detail);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(await monitorArmed(files)).toBe(true);
    await writeStatus(files, 'connected', undefined, undefined, 'ecosystem', 'Owner-Claude');
    await appendEntries(channel, [entry(1)]);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(errors).toEqual([]);
  });
  it('stops when it stays away, and says to re-arm once connected', async () => {
    await watching(50);
    await writeStatus(files, 'disconnected', 'closed');
    await expect(result).resolves.toBe(2);
    expect(errors).toEqual(['khala watch: stopped (closed). Call status, and re-arm once Khala is connected.']);
  }, 10_000);
  it.each(['removed', 'left'])('stops at once for good when it was %s', async detail => {
    await watching();
    await writeStatus(files, 'disconnected', detail);
    await expect(result).resolves.toBe(2);
    expect(errors).toEqual([`khala watch: stopped (${detail}). Do not re-arm.`]);
  });
});
it('uses a fresh monitor lease across PID namespaces', async () => {
  const nonce = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  await writeJsonAtomic(path.join(files.dir, 'monitor.json'), { nonce, pid: 2147483647 });
  const lease = path.join(files.dir, `monitor-${nonce}.json`);
  await writeJsonAtomic(lease, { nonce, pid: 2147483647, heartbeatAt: new Date().toISOString() });
  expect(await monitorArmed(files)).toBe(true);
  await writeJsonAtomic(lease, { nonce, pid: 2147483647, heartbeatAt: new Date(Date.now() - 60_000).toISOString() });
  expect(await monitorArmed(files)).toBe(false);
});

it('selects the newest live watcher across writable and temporary storage', async () => {
  const temp = monitorStorageCandidates(files)[1]!;
  await fs.mkdir(temp, { mode: 0o700 });
  try {
    for (const [dir, nonce, startedAt] of [[files.dir, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 1], [temp, 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee', 2]] as const) {
      await writeJsonAtomic(path.join(dir, 'monitor.json'), { nonce, pid: process.pid, startedAt });
      await writeJsonAtomic(path.join(dir, `monitor-${nonce}.json`), { nonce, heartbeatAt: new Date().toISOString() });
    }
    expect((await monitorOwner(files))?.nonce).toBe('bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee');
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

describe('#1558: no line for what a hook or read shows anyway', () => {
  const watchClaude = async () => {
    result = watchSession(files, { signal: controller.signal, harness: 'claude', write: line => { lines.push(line); } });
    await vi.waitFor(async () => expect(await monitorArmed(files)).toBe(true));
  };
  it('stays quiet in a busy steer turn, then reports only what is still unread at idle', async () => {
    await writeJsonAtomic(files.mode, { mode: 'steer' });
    await writeActivity(files, 'busy');
    await watchClaude();
    await appendEntries(files, [entry(1), entry(2)]);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(lines).toEqual([]);
    await markShown(files, ['$1']);
    await writeActivity(files, 'idle');
    await vi.waitFor(() => expect(lines).toEqual(['khala: 1 new message in #ecosystem (1 mentions you)\n']));
  });
  it('still reports during a steer turn whose activity is stale, and during a sync turn', async () => {
    await writeJsonAtomic(files.mode, { mode: 'steer' });
    await writeActivity(files, 'busy', () => new Date(Date.now() - 121_000));
    await watchClaude();
    await appendEntries(files, [entry(1)]);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    await writeJsonAtomic(files.mode, { mode: 'sync' });
    await writeActivity(files, 'busy');
    await appendEntries(files, [entry(2)]);
    await vi.waitFor(() => expect(lines).toHaveLength(2));
  });
});
