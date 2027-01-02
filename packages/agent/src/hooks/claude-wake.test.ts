import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { InboxEntry } from '@khala/contracts/m1/inbox';
import { channelFiles, ensureStateDir, filesForDir, openSessionDir, writeJsonAtomic, writeStatus, writeStateFile, type SessionFiles } from '../state';
import { appendEntries, markShown, unreadCount } from '../inbox';
import { writeActivity } from '../activity';
import sessionStartHook from '../../hooks/session-start';
import { DEADLINE_MS, unreadMessages, watch } from '../../hooks/claude-wake';

const bin = fileURLToPath(new URL('../../bin/khala.mjs', import.meta.url));
const sessionStart = JSON.stringify({ session_id: 'session', hook_event_name: 'SessionStart', source: 'startup' });
const input = JSON.stringify({ session_id: 'session', hook_event_name: 'Stop', stop_hook_active: false });
const notice = 'Khala: new channel messages. They arrive in the next hook context.\n';
let root: string;
let files: SessionFiles;
let children: ChildProcess[];
const entry = (id = 1, kind: InboxEntry['kind'] = 'message'): InboxEntry => ({ eventId: `$e${id}`, roomId: '!r:local', ts: '2026-10-01T12:00:00Z', sender: '@s:local', senderLabel: 'Sender', senderKind: 'human', kind, body: 'private body' });
function observe(child: ChildProcess) {
  children.push(child);
  let stdout = '', stderr = '';
  child.stdout!.on('data', chunk => { stdout += chunk; });
  child.stderr!.on('data', chunk => { stderr += chunk; });
  const result = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
  return { child, result };
}
function start(stdin = input, deadline = 3000, entrypoint = 'cli') {
  const process = observe(spawn(globalThis.process.execPath, [bin, 'hook', 'claude-wake'], {
    env: { ...globalThis.process.env, XDG_STATE_HOME: root, CLAUDE_CODE_ENTRYPOINT: entrypoint, KHALA_WAKE_TEST_POLL_MS: '50', KHALA_WAKE_TEST_DEADLINE_MS: String(deadline) },
  }));
  process.child.stdin!.end(stdin);
  return process;
}
async function watcher() {
  return JSON.parse(await fs.readFile(path.join(files.dir, 'watcher.json'), 'utf8'));
}
async function owner() {
  try { return JSON.parse(await fs.readFile(path.join(files.dir, 'watcher.json'), 'utf8')).nonce as string; }
  catch { return undefined; }
}
async function armed(previous?: string) {
  await vi.waitFor(async () => { const nonce = await owner(); expect(nonce).toBeTruthy(); expect(nonce).not.toBe(previous); }, { timeout: 1500, interval: 10 });
}
async function seed(state: 'idle' | 'busy' = 'idle', entries: InboxEntry[] = []) {
  files = await openSessionDir('claude', 'session', { XDG_STATE_HOME: root });
  await appendEntries(files, entries);
  await writeActivity(files, state);
}
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-wake-')); children = []; });
afterEach(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
  await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise(resolve => child.once('close', resolve))));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});
it('ignores missing sessions without creating files or entering the timed watcher', async () => {
  const now = vi.fn(() => new Date());
  const stderr = { write: vi.fn() };
  expect(await watch(input, [], { env: { XDG_STATE_HOME: root }, now, stderr })).toBe(0);
  expect(now).not.toHaveBeenCalled();
  expect(stderr.write).not.toHaveBeenCalled();
  expect(await start().result).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(await fs.readdir(root)).toEqual([]);
});
it.each(['garbage', 'null', '{}', '{"session_id":"..","hook_event_name":"Stop"}', '{"session_id":"../x","hook_event_name":"Stop"}', '{"session_id":"session","hook_event_name":"UserPromptSubmit"}'])('silently ignores invalid input %s', async stdin => {
  expect(await start(stdin).result).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(await fs.readdir(root)).toEqual([]);
});
it('wakes within 1s after append, without claiming or changing inbox/cursor/activity', async () => {
  await seed();
  await writeJsonAtomic(files.cursor, { lastDeliveredEventId: null, deliveredCount: 0 });
  const cursor = await fs.readFile(files.cursor);
  const activity = await fs.readFile(path.join(files.dir, 'activity.json'));
  const running = start();
  await armed();
  await sleep(300);
  const appendedAt = Date.now();
  await appendEntries(files, [entry()]);
  const inbox = await fs.readFile(files.inbox);
  expect(await running.result).toEqual({ code: 2, stdout: '', stderr: notice });
  expect(Date.now() - appendedAt).toBeLessThan(1000);
  expect(await watcher()).toMatchObject({ pid: running.child.pid, parentPid: process.pid, state: 'woke' });
  expect(await fs.readFile(files.cursor)).toEqual(cursor);
  expect(await fs.readFile(files.inbox)).toEqual(inbox);
  expect(await fs.readFile(path.join(files.dir, 'activity.json'))).toEqual(activity);
  expect((await fs.stat(path.join(files.dir, 'watcher.json'))).mode & 0o777).toBe(0o600);
  expect((await fs.stat(files.dir)).mode & 0o777).toBe(0o700);
});
it('stays running while busy and wakes within 500ms of idle', async () => {
  await seed('busy', [entry()]);
  const running = start();
  await armed();
  await sleep(1000);
  expect(running.child.exitCode).toBeNull();
  const flippedAt = Date.now();
  await writeActivity(files, 'idle');
  expect(await running.result).toEqual({ code: 2, stdout: '', stderr: notice });
  expect(Date.now() - flippedAt).toBeLessThan(500);
});
it.each(['missing', 'invalid'])('treats %s activity as busy', async variant => {
  await seed('idle', [entry()]);
  const activity = path.join(files.dir, 'activity.json');
  if (variant === 'missing') await fs.unlink(activity); else await fs.writeFile(activity, '{"state":"idle"}');
  expect(await start(input, 200).result).toEqual({ code: 0, stdout: '', stderr: '' });
});
it.each([{ entries: [] }, { entries: [entry(1, 'event')] }])('waits until the 3s deadline for no unread messages: %j', async ({ entries }) => {
  await seed('idle', entries);
  const running = start();
  await armed();
  const armedAt = Date.now();
  await sleep(1000);
  expect(running.child.exitCode).toBeNull();
  expect(await running.result).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(Date.now() - armedAt).toBeGreaterThan(2700);
  expect(Date.now() - armedAt).toBeLessThan(3500);
});
it('supersedes the old watcher within 200ms; only the new watcher wakes', async () => {
  await seed('busy', [entry()]);
  const first = start();
  await armed();
  const firstNonce = await owner();
  const second = start();
  await armed(firstNonce);
  const secondArmed = Date.now();
  expect(await first.result).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(Date.now() - secondArmed).toBeLessThan(200);
  expect(await watcher()).toMatchObject({ pid: second.child.pid, parentPid: process.pid, state: 'armed' });
  await writeActivity(files, 'idle');
  expect(await second.result).toEqual({ code: 2, stdout: '', stderr: notice });
});
it('exits silently within 500ms when the launching parent dies', async () => {
  await seed();
  const exitProbe = path.join(root, 'exit-probe.mjs');
  const exitFile = path.join(root, 'child-exit');
  await fs.writeFile(exitProbe, `import {writeFileSync} from 'node:fs'; if(process.argv[1]===${JSON.stringify(bin)}) process.on('exit',code=>writeFileSync(${JSON.stringify(exitFile)},String(code)));`);
  const launcher = spawn(process.execPath, ['-e', `const {spawn}=require('node:child_process'); const c=spawn(process.execPath,[process.argv[1],'hook','claude-wake'],{stdio:['pipe',process.stdout,process.stderr]}); c.stdin.end(process.argv[2]); setInterval(()=>{},1000);`, bin, input], {
    env: { ...process.env, NODE_OPTIONS: `--import=${exitProbe}`, XDG_STATE_HOME: root, KHALA_WAKE_TEST_POLL_MS: '50', KHALA_WAKE_TEST_DEADLINE_MS: '3000' },
  });
  const running = observe(launcher);
  await armed();
  const killedAt = Date.now();
  launcher.kill();
  // The child holds the inherited pipes open until it notices parent loss.
  const result = await running.result;
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe('');
  expect(await fs.readFile(exitFile, 'utf8')).toBe('0');
  expect((await watcher()).state).toBe('exited');
  expect(Date.now() - killedAt).toBeLessThan(500);
});
it('handles corrupt cursor/lines and wakes only for valid unread messages', async () => {
  await seed();
  await fs.writeFile(files.cursor, '{broken');
  await fs.writeFile(files.inbox, 'broken\n' + JSON.stringify(entry()) + '\n' + JSON.stringify(entry(2)));
  expect(await start().result).toEqual({ code: 2, stdout: '', stderr: notice });
});
it.each([0, 1, 2, 4, -1])('matches inbox unreadCount with cursor %s, corrupt records and a partial tail', async deliveredCount => {
  await seed('idle', [entry(1), entry(2, 'event'), entry(3), entry(4, 'event')]);
  await fs.writeFile(files.inbox, 'broken\nnull\n' + await fs.readFile(files.inbox, 'utf8') + JSON.stringify(entry(5)));
  await writeJsonAtomic(files.cursor, { lastDeliveredEventId: null, deliveredCount });
  expect(await unreadMessages(files.dir)).toBe((await unreadCount(files.dir)).messages);
});
it('keeps listening through storage errors, reports failing, and wakes after recovery', async () => {
  await seed('idle', [entry()]);
  await fs.mkdir(files.cursor);
  const running = start();
  await vi.waitFor(async () => expect((await watcher()).state).toBe('failing'), { timeout: 1500, interval: 10 });
  expect(running.child.exitCode).toBeNull();
  await fs.rm(files.cursor, { recursive: true });
  expect(await running.result).toEqual({ code: 2, stdout: '', stderr: 'khala: wake watcher error (EISDIR); retrying.\n' + notice });
  expect((await watcher()).state).toBe('woke');
  const env = { XDG_STATE_HOME: root, KHALA_WAKE_TEST_DEADLINE_MS: '300', KHALA_WAKE_TEST_POLL_MS: '10' };
  expect(await watch(input, [], { env, now: () => new Date(), stderr: { write: () => { throw Error('failed'); } } })).toBe(0);
  expect((await watcher()).state).toBe('expired');
});
it('never wakes mid-turn during a long tool call, but wakes after an Esc interrupt', async () => {
  await seed('busy', [entry()]);
  await writeActivity(files, 'busy', () => new Date(Date.now() - 600_000));
  const transcript = path.join(root, 'transcript.jsonl');
  await fs.writeFile(transcript, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'tool_use' }] } }) + '\n');
  const stop = JSON.stringify({ ...JSON.parse(input), transcript_path: transcript });
  expect(await start(stop, 300).result).toEqual({ code: 0, stdout: '', stderr: '' });
  await fs.appendFile(transcript, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: '[Request interrupted by user]' } }) + '\n');
  expect(await start(stop).result).toEqual({ code: 2, stdout: '', stderr: notice });
});
it('exits at once under claude -p, which would wait for the hook before exiting', async () => {
  await seed('idle');
  expect(await start(input, 60_000, 'sdk-cli').result).toEqual({ code: 0, stdout: '', stderr: '' });
  await expect(fs.stat(path.join(files.dir, 'watcher.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});
it.each(['busy', 'claimed', 'superseded'])('rechecks %s after observing unread messages', async race => {
  await seed('idle', [entry()]);
  const realRead = fs.readFile;
  let inboxReads = 0;
  vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
    const result = await realRead(...args);
    if (args[0] === files.inbox && ++inboxReads === 1) {
      if (race === 'busy') await writeActivity(files, 'busy');
      if (race === 'claimed') await writeJsonAtomic(files.cursor, { lastDeliveredEventId: '$e1', deliveredCount: 1 });
      if (race === 'superseded') await writeJsonAtomic(path.join(files.dir, 'watcher.json'), { nonce: 'new-owner', armedAt: new Date().toISOString() });
    }
    return result;
  });
  const stderr = { write: vi.fn() };
  expect(await watch(input, [], { env: { XDG_STATE_HOME: root, KHALA_WAKE_TEST_DEADLINE_MS: '100', KHALA_WAKE_TEST_POLL_MS: '10' }, now: () => new Date(), stderr })).toBe(0);
  expect(stderr.write).not.toHaveBeenCalled();
});

it('exits silently at the deadline in async despite idle unread messages', async () => {
  await seed('idle', [entry()]);
  await writeJsonAtomic(files.mode, { mode: 'async' });
  expect(await start(input, 250).result).toEqual({ code: 0, stdout: '', stderr: '' });
});
it('keeps polling in async and wakes after switching to sync', async () => {
  await seed('idle', [entry()]);
  await writeJsonAtomic(files.mode, { mode: 'async' });
  const running = start();
  await armed(); await sleep(250);
  expect(running.child.exitCode).toBeNull();
  await writeJsonAtomic(files.mode, { mode: 'sync' });
  expect(await running.result).toEqual({ code: 2, stdout: '', stderr: notice });
});

async function channel(name: string, mode = 'sync', entries = [entry()]) {
  const target = filesForDir(path.join(files.dir, 'channels', name));
  await fs.mkdir(target.dir, { recursive: true, mode: 0o700 });
  await writeJsonAtomic(target.mode, { mode });
  await appendEntries(target, entries);
  return target;
}
it('wakes for sync channel B even when the legacy root is async', async () => {
  await seed();
  await writeJsonAtomic(files.mode, { mode: 'async' });
  await channel('b');
  expect(await start().result).toEqual({ code: 2, stdout: '', stderr: notice });
});
it('does not wake for async channels beside an empty sync channel', async () => {
  await seed();
  await channel('a', 'async');
  await channel('b', 'sync', []);
  expect(await start(input, 200).result).toEqual({ code: 0, stdout: '', stderr: '' });
});
it('counts the legacy inbox and channel inbox separately without advancing cursors', async () => {
  await seed('idle', [entry()]);
  const target = await channel('b', 'steer', [entry(2), entry(3)]);
  await writeJsonAtomic(target.cursor, { deliveredCount: 1, lastDeliveredEventId: '$e2' });
  const cursor = await fs.readFile(target.cursor);
  expect(await unreadMessages(files.dir)).toBe(2);
  expect(await fs.readFile(target.cursor)).toEqual(cursor);
});
it('finds a channel joined after the watcher is armed', async () => {
  await seed();
  const running = start();
  await armed();
  await channel('later');
  expect(await running.result).toEqual({ code: 2, stdout: '', stderr: notice });
});

it('retains backup wake after the former 50-minute and 24-hour deadlines', async () => {
  await seed('idle', [entry()]);
  let reads = 0;
  const now = () => new Date(reads++ === 0 ? 0 : 25 * 60 * 60 * 1000);
  const stderr = { write: vi.fn() };
  expect(await watch(input, [], { env: { XDG_STATE_HOME: root }, now, stderr })).toBe(2);
  expect(stderr.write).toHaveBeenCalledExactlyOnceWith(notice);
});

it('defaults to a 24-day deadline and records expiry at its boundary', async () => {
  expect(DEADLINE_MS).toBe(24 * 24 * 60 * 60 * 1000);
  await seed('idle', [entry()]);
  let reads = 0;
  const stderr = { write: vi.fn() };
  expect(await watch(input, [], { env: { XDG_STATE_HOME: root }, now: () => new Date(reads++ === 0 ? 0 : DEADLINE_MS), stderr })).toBe(0);
  expect(stderr.write).not.toHaveBeenCalled();
  expect(await watcher()).toMatchObject({ armedAt: new Date(0).toISOString(), pid: process.pid, parentPid: process.ppid, state: 'expired' });
});

it('does not overwrite a re-arm that races the exit-state write', async () => {
  await seed();
  const replacement = { nonce: 'replacement', armedAt: new Date().toISOString(), pid: 123, parentPid: 456, state: 'armed' };
  const realOpen = fs.open;
  vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    const file = await realOpen(...args);
    const read = file.readFile.bind(file);
    vi.spyOn(file, 'readFile').mockImplementationOnce(async () => {
      const body = await read('utf8');
      await writeJsonAtomic(path.join(files.dir, 'watcher.json'), replacement);
      return body;
    });
    return file;
  });
  let reads = 0;
  expect(await watch(input, [], { env: { XDG_STATE_HOME: root }, now: () => new Date(reads++ === 0 ? 0 : DEADLINE_MS), stderr: { write: vi.fn() } })).toBe(0);
  expect(await watcher()).toEqual(replacement);
});

it('does not arm or wake after machine-wide withdrawal', async () => {
  const { writeWakeSettings } = await import('../wake/shared');
  const { stateRoot } = await import('../state');
  const env = { XDG_STATE_HOME: root };
  await seed('idle', [entry()]);
  await writeWakeSettings(stateRoot(env), { consent: {}, off: { 'claude/watcher': { at: 'now' } } });
  const { watch } = await import('../../hooks/claude-wake');
  let stderr = '';
  expect(await watch(input, [], { env, now: () => new Date(), stderr: { write: line => { stderr += line; return true; } } })).toBe(0);
  expect(stderr).toBe('');
  expect(await owner()).toBeUndefined();
});

async function joinedChannel(state: 'connected' | 'send_failed' | 'disconnected' | 'joining' = 'connected') {
  const target = channelFiles(files, '!joined:local');
  await ensureStateDir(target.dir);
  await writeStateFile(target.dir, 'channel.json', { roomId: '!joined:local', joinedAt: new Date().toISOString() });
  await writeStatus(target, state);
  return target;
}
it.each(['startup', 'resume'])('arms SessionStart %s with a joined channel and shares Stop ownership', async source => {
  await seed('busy');
  const target = await joinedChannel();
  const first = start(JSON.stringify({ session_id: 'session', hook_event_name: 'SessionStart', source }));
  await armed();
  const nonce = await owner();
  expect(nonce).toMatch(/^[a-f0-9]{12}$/);
  const second = start();
  await armed(nonce);
  expect(await first.result).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(second.child.exitCode).toBeNull();
  await appendEntries(target, [entry()]);
  await writeActivity(files, 'idle');
  expect(await second.result).toEqual({ code: 2, stdout: '', stderr: notice });
  expect(await watcher()).toMatchObject({ pid: second.child.pid, state: 'woke' });
});
it.each(['missing', 'joining', 'disconnected'] as const)('does not arm SessionStart for %s channel status, even with aggregate connected', async state => {
  await seed();
  await writeStatus(files, 'connected');
  const target = await joinedChannel(state === 'missing' ? 'connected' : state);
  if (state === 'missing') await fs.unlink(target.status);
  expect(await start(sessionStart).result).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(await owner()).toBeUndefined();
});
it('does not arm or wake SessionStart after machine-wide withdrawal', async () => {
  const { writeWakeSettings } = await import('../wake/shared');
  const { stateRoot } = await import('../state');
  const env = { XDG_STATE_HOME: root, CLAUDE_CODE_ENTRYPOINT: 'cli' };
  await seed('idle', [entry()]);
  await joinedChannel();
  await writeWakeSettings(stateRoot(env), { consent: {}, off: { 'claude/watcher': { at: 'now' } } });
  let stderr = '';
  expect(await watch(sessionStart, [], { env, now: () => new Date(), stderr: { write: line => { stderr += line; return true; } } })).toBe(0);
  expect(stderr).toBe('');
  expect(await owner()).toBeUndefined();
});
it('does not arm an unjoined SessionStart session', async () => {
  await seed();
  expect(await start(sessionStart).result).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(await owner()).toBeUndefined();
});
it.each(['sdk-cli', 'sdk-ts', 'sdk-py', 'claude-desktop', 'claude-vscode', 'unknown'])('exits SessionStart immediately in %s hosts despite joined channels', async entrypoint => {
  await seed();
  await joinedChannel();
  const started = Date.now();
  expect(await start(sessionStart, 24 * 60 * 60 * 1000, entrypoint).result).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(Date.now() - started).toBeLessThan(1500);
  expect(await owner()).toBeUndefined();
});
it('uses the same 24-day deadline for SessionStart', async () => {
  await seed();
  await joinedChannel('send_failed');
  let reads = 0;
  expect(await watch(sessionStart, [], { env: { XDG_STATE_HOME: root, CLAUDE_CODE_ENTRYPOINT: 'cli' }, now: () => new Date(reads++ === 0 ? 0 : DEADLINE_MS), stderr: { write: vi.fn() } })).toBe(0);
  expect(await watcher()).toMatchObject({ armedAt: new Date(0).toISOString(), state: 'expired' });
});

it('wakes before the first Stop after synchronous startup initializes idle', async () => {
  await seed('busy');
  const target = await joinedChannel();
  vi.stubEnv('XDG_STATE_HOME', root);
  vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'cli');
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  await sessionStartHook(sessionStart, []);
  stdout.mockRestore();
  const running = start(sessionStart);
  await armed();
  await appendEntries(target, [entry()]);
  expect(await running.result).toEqual({ code: 2, stdout: '', stderr: notice });
});
it('does not reset a first prompt that starts before the SessionStart watcher arms', async () => {
  await seed('busy');
  const target = await joinedChannel();
  await appendEntries(target, [entry()]);
  const activity = await fs.readFile(path.join(files.dir, 'activity.json'));
  expect(await start(sessionStart, 150).result).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(await fs.readFile(path.join(files.dir, 'activity.json'))).toEqual(activity);
});

it.each(['clear', 'compact'])('does not arm SessionStart %s during session maintenance', async source => {
  await seed('busy');
  await joinedChannel();
  expect(await start(JSON.stringify({ session_id: 'session', hook_event_name: 'SessionStart', source })).result).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(await owner()).toBeUndefined();
});

it('arms SessionStart from a connected legacy channel status', async () => {
  await seed('idle', [entry()]);
  await writeStatus(files, 'connected');
  expect(await start(sessionStart).result).toEqual({ code: 2, stdout: '', stderr: notice });
});
it('fails closed when the SessionStart host entrypoint is missing', async () => {
  await seed();
  await joinedChannel();
  const now = vi.fn(() => new Date());
  expect(await watch(sessionStart, [], { env: { XDG_STATE_HOME: root }, now, stderr: { write: vi.fn() } })).toBe(0);
  expect(now).not.toHaveBeenCalled();
  expect(await owner()).toBeUndefined();
});

async function restorableChannel() {
  const target = await joinedChannel('disconnected');
  await writeStatus(target, 'disconnected', 'closed');
  const secret = 'a'.repeat(43);
  await writeStateFile(files.dir, 'rejoin.json', { secret });
  const authorization = { roomId: '!joined:local', workspace: path.resolve(process.env.PWD ?? process.cwd()),
    secretHash: createHash('sha256').update(secret).digest('hex'), link: 'https://khala.example/channel', label: 'Agent' };
  await writeStateFile(target.dir, 'resume.json', authorization);
  return { target, authorization };
}
it('arms a cleanly closed resume, waits through joining, then wakes before its first Stop', async () => {
  await seed('busy');
  const { target } = await restorableChannel();
  vi.stubEnv('XDG_STATE_HOME', root);
  vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'cli');
  const resume = JSON.stringify({ session_id: 'session', hook_event_name: 'SessionStart', source: 'resume' });
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  await sessionStartHook(resume, []);
  stdout.mockRestore();
  expect(JSON.parse(await fs.readFile(path.join(files.dir, 'activity.json'), 'utf8')).state).toBe('idle');
  await appendEntries(target, [entry()]);
  const running = start(resume);
  await armed();
  const nonce = await owner();
  await sleep(150);
  expect(running.child.exitCode).toBeNull();
  await writeStatus(target, 'joining');
  await sleep(150);
  expect(running.child.exitCode).toBeNull();
  expect(await owner()).toBe(nonce);
  await writeStatus(target, 'connected');
  expect(await running.result).toEqual({ code: 2, stdout: '', stderr: notice });
});
it('Stop supersedes a restorable SessionStart owner without resetting busy activity', async () => {
  await seed('busy');
  const { target } = await restorableChannel();
  const activity = await fs.readFile(path.join(files.dir, 'activity.json'));
  const first = start(sessionStart);
  await armed();
  const nonce = await owner();
  const second = start();
  await armed(nonce);
  expect(await first.result).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(await fs.readFile(path.join(files.dir, 'activity.json'))).toEqual(activity);
  await writeStatus(target, 'connected');
  await appendEntries(target, [entry()]);
  await writeActivity(files, 'idle');
  expect(await second.result).toEqual({ code: 2, stdout: '', stderr: notice });
});
it.each(['room', 'workspace', 'hash', 'secret', 'link', 'label', 'localTransport', 'localRoom', 'missing'])(
  'rejects %s resume authorization in both SessionStart gates', async invalid => {
    await seed('busy');
    const { target, authorization } = await restorableChannel();
    const altered: Record<string, unknown> = { ...authorization };
    if (invalid === 'room') altered.roomId = '!other:local';
    if (invalid === 'workspace') altered.workspace = '/other';
    if (invalid === 'hash') altered.secretHash = 'wrong';
    if (invalid === 'link') altered.link = null;
    if (invalid === 'label') altered.label = null;
    if (invalid === 'localTransport') altered.localCredentials = { transport: 'hosted', roomId: authorization.roomId };
    if (invalid === 'localRoom') altered.localCredentials = { transport: 'local', roomId: '!other:local' };
    if (invalid === 'secret') await writeStateFile(files.dir, 'rejoin.json', { secret: 'invalid' });
    await writeStateFile(target.dir, 'resume.json', altered);
    if (invalid === 'missing') await fs.unlink(path.join(target.dir, 'resume.json'));
    vi.stubEnv('XDG_STATE_HOME', root);
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'cli');
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await sessionStartHook(sessionStart, []);
    stdout.mockRestore();
    expect(JSON.parse(await fs.readFile(path.join(files.dir, 'activity.json'), 'utf8')).state).toBe('busy');
    expect(await start(sessionStart).result).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await owner()).toBeUndefined();
  },
);
it.each(['left', 'removed', 'revoked', 'channel_deleted'])(
  'exits an armed restore when the channel becomes %s, despite stale unread messages', async detail => {
    await seed();
    const { target } = await restorableChannel();
    const running = start(sessionStart);
    await armed();
    await writeStatus(target, 'disconnected', detail);
    await appendEntries(target, [entry()]);
    expect(await running.result).toEqual({ code: 0, stdout: '', stderr: '' });
    expect((await watcher()).state).toBe('exited');
    expect(await start(sessionStart).result).toEqual({ code: 0, stdout: '', stderr: '' });
  },
);
it('exits when the last restorable channel is removed', async () => {
  await seed();
  const { target } = await restorableChannel();
  const running = start(sessionStart);
  await armed();
  await fs.rm(target.dir, { recursive: true });
  expect(await running.result).toEqual({ code: 0, stdout: '', stderr: '' });
});
it('counts only Sync messages from people or naming the agent, but every Steer message', async () => {
  const agent = (id: number, body: string): InboxEntry => ({ ...entry(id), senderKind: 'agent', body });
  await seed('idle', [agent(1, 'CI is green'), agent(2, 'over to you, scout'), entry(3)]);
  await writeStatus(files, 'connected', undefined, undefined, 'Ops', 'Scout');
  expect(await unreadMessages(files.dir)).toBe(2);
  await channel('b', 'steer', [agent(4, 'CI is green')]);
  expect(await unreadMessages(files.dir)).toBe(3);
});

it('#1558: does not wake for what read already showed', async () => {
  await seed('idle', [entry(1), entry(2)]);
  await markShown(files, ['$e2']);
  expect(await unreadMessages(files.dir)).toBe(1);
  await markShown(files, ['$e1']);
  expect(await unreadMessages(files.dir)).toBe(0);
});
it('#1558: lets an armed Monitor wake first, and still wakes as its backup', async () => {
  await seed('idle', [entry()]);
  const nonce = '00000000-0000-4000-8000-000000000000';
  await writeJsonAtomic(path.join(files.dir, `monitor-${nonce}.json`), { nonce, pid: process.pid, heartbeatAt: new Date().toISOString() });
  await writeJsonAtomic(path.join(files.dir, 'monitor.json'), { nonce, pid: process.pid, startedAt: Date.now() });
  expect(await start(input, 400).result).toEqual({ code: 0, stdout: '', stderr: '' });
  vi.stubEnv('KHALA_WAKE_TEST_MONITOR_GRACE_MS', '300');
  expect(await start().result).toEqual({ code: 2, stdout: '', stderr: notice });
});
