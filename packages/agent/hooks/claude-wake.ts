import type { Harness } from '@khala/contracts/m1/agent-join';
import fs from 'node:fs/promises';
import path from 'node:path';
import { driverAllowed } from '../src/wake/shared/settings';
import { filesForDir, stateRoot, resolveStateDir, readJson as readState, type StatusFile } from '../src/state';
import { readListeningMode } from '../src/mode';
import { wakesAgent } from '../src/events/receive';
import { wakeStart } from '../src/inbox';
import { monitorArmed } from '../src/watch';
import { sessionStartWakeChannels } from '../src/session-start-wake';
import { adapterFor } from '../src/harness';
import { claudeAgentId, supersededHarness } from '../src/folder-agent';
import { claudeTranscriptInterrupted } from '../src/harness/claude-transcript';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const NOTICE = 'Khala: new channel messages. They arrive in the next hook context.\n';
// Only an asyncRewake hook can wake an idle Claude session, and Claude kills it at the hook timeout.
// ponytail: 24 days stays under Node's 2^31 ms timer cap; a session idle longer shows "lapsed" until any prompt.
export const DEADLINE_MS = 24 * 24 * 60 * 60 * 1000;
const POLL_MS = 500;
/** An armed Monitor wakes the session first; a second wake would bring an empty turn. This stays its backup. */
const MONITOR_GRACE_MS = 30_000;
type IO = { stderr: Pick<NodeJS.WriteStream, 'write'>; env: NodeJS.ProcessEnv; now: () => Date };
async function readJson(file: string): Promise<{ nonce?: string; mode?: string; state?: string; updatedAt?: string; lastDeliveredEventId?: string | null; deliveredCount?: number; nudgedCount?: number; readEventIds?: string[] } | null> {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Match inbox unreadCount: ignore corrupt records and incomplete trailing writes. */
async function unreadChannelMessages(dir: string): Promise<number> {
  const files = filesForDir(dir);
  const mode = await readListeningMode(files);
  const you = (await readState<StatusFile>(files.status))?.displayName;
  const cursor = await readJson(path.join(dir, 'cursor.json'));
  const delivered = cursor && (cursor.lastDeliveredEventId === null || typeof cursor.lastDeliveredEventId === 'string')
    && Number.isSafeInteger(cursor.deliveredCount) && typeof cursor.deliveredCount === 'number' && cursor.deliveredCount >= 0 ? wakeStart({ ...cursor, deliveredCount: cursor.deliveredCount }) : 0;
  let content: string;
  try { content = await fs.readFile(path.join(dir, 'inbox.jsonl'), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error; }
  const read = new Set(Array.isArray(cursor?.readEventIds) ? cursor.readEventIds : []);
  let index = 0, messages = 0;
  for (const line of content.split('\n').slice(0, -1)) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || !['eventId', 'roomId', 'ts', 'sender', 'senderLabel', 'body'].every(key => typeof entry[key] === 'string')
      || !['human', 'agent', 'unknown'].includes(entry.senderKind) || !['message', 'event'].includes(entry.kind)) continue;
    if (index++ >= delivered && !read.has(entry.eventId) && wakesAgent(entry, mode, you)) messages++;
  }
  return messages;
}
/** Re-list each observation so channels joined while Stop is waiting are included. */
export async function unreadMessages(dir: string): Promise<number> {
  const directories = [dir];
  try {
    for (const entry of await fs.readdir(path.join(dir, 'channels'), { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) directories.push(path.join(dir, 'channels', entry.name));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let messages = 0;
  for (const directory of directories) {
    if (await readListeningMode(filesForDir(directory)) === 'mute') continue;
    messages += await unreadChannelMessages(directory);
  }
  return messages;
}
function testDuration(value: string | undefined, fallback: number): number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}
function parentAlive(parent: number): boolean {
  if (process.ppid !== parent) return false;
  try { process.kill(parent, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') return true; throw error; }
}

export async function watch(stdin: string, _argv: readonly string[], io: IO = { stderr: process.stderr, env: process.env, now: () => new Date() }): Promise<number> {
  let temporary: string | undefined;
  let finish: (() => Promise<void>) | undefined;
  let state: 'armed' | 'failing' | 'woke' | 'exited' | 'expired' = 'exited';
  try {
    const parent = process.ppid;
    const input = JSON.parse(stdin);
    if (!['Stop', 'SessionStart'].includes(input?.hook_event_name) || typeof input.session_id !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.session_id)) return 0;
    if (!await driverAllowed(stateRoot(io.env), 'claude', 'watcher', false)) return 0;
    const dir = resolveStateDir(adapterFor('claude')!.id as Harness,
      await claudeAgentId(io.env, input.session_id), io.env);
    if (!(await fs.stat(dir)).isDirectory()) return 0;
    // A newer session in this folder owns the agent; re-arming here would steal its watcher.
    if (await supersededHarness(dir)) return 0;
    // `claude -p` (sdk-cli) waits for this hook before exiting, and an ended run has nothing to wake.
    if (io.env.CLAUDE_CODE_ENTRYPOINT === 'sdk-cli') return 0;
    if (input.hook_event_name === 'SessionStart') {
      // Claude maps -p to sdk-cli; hooks have piped stdio even in the TUI.
      // Fail closed for SDK, desktop and unknown hosts. Stop keeps its existing behavior.
      if (io.env.CLAUDE_CODE_ENTRYPOINT !== 'cli' || !['startup', 'resume'].includes(input.source)) return 0;
      const files = filesForDir(dir);
      if (!(await sessionStartWakeChannels(files, io.env)).length) return 0;
    }
    const nonce = randomBytes(6).toString('hex');
    const owner = path.join(dir, 'watcher.json');
    temporary = path.join(dir, `.watcher-${nonce}.tmp`);
    const started = io.now();
    const record = { nonce, armedAt: started.toISOString(), pid: process.pid, parentPid: parent, state: 'armed' };
    await fs.writeFile(temporary, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, owner);
    temporary = undefined;
    finish = async () => {
      // Re-arm replaces the inode. Updating this handle cannot overwrite a
      // newer owner, even if its rename races the nonce check below.
      const file = await fs.open(owner, 'r+');
      try {
        if (JSON.parse(await file.readFile('utf8')).nonce !== nonce) return;
        const body = JSON.stringify({ ...record, state }) + '\n';
        await file.write(body, 0, 'utf8');
        await file.truncate(Buffer.byteLength(body));
      } finally { await file.close(); }
    };
    const deadline = started.getTime() + testDuration(io.env.KHALA_WAKE_TEST_DEADLINE_MS, DEADLINE_MS);
    const poll = testDuration(io.env.KHALA_WAKE_TEST_POLL_MS, POLL_MS);
    const owns = async () => (await readJson(owner))?.nonce === nonce;
    const idle = async () => {
      const activity = await readJson(path.join(dir, 'activity.json'));
      const at = typeof activity?.updatedAt === 'string' ? Date.parse(activity.updatedAt) : NaN;
      // Esc skips Stop and leaves busy behind; only a transcript interrupt ends that turn.
      // A busy age limit would wake mid-turn during one long tool call.
      return Number.isFinite(at) && (activity?.state === 'idle' || activity?.state === 'busy' && at > 0
        && await claudeTranscriptInterrupted(typeof input.transcript_path === 'string' ? input.transcript_path : undefined, activity.updatedAt!));
    };
    const unread = async () => {
      if (input.hook_event_name !== 'SessionStart') return unreadMessages(dir);
      let messages = 0;
      for (const channel of await sessionStartWakeChannels(filesForDir(dir), io.env)) {
        if (channel.connected && await readListeningMode(channel.files) !== 'mute') messages += await unreadChannelMessages(channel.files.dir);
      }
      return messages;
    };
    const grace = testDuration(io.env.KHALA_WAKE_TEST_MONITOR_GRACE_MS, MONITOR_GRACE_MS);
    let waitingSince: number | undefined;
    while (io.now().getTime() < deadline) {
      try {
        if (!await driverAllowed(stateRoot(io.env), 'claude', 'watcher', false) || !await owns() || !parentAlive(parent)) return 0;
        if (input.hook_event_name === 'SessionStart' && !(await sessionStartWakeChannels(filesForDir(dir), io.env)).length) return 0;
        const waiting = await idle() && await unread() > 0;
        waitingSince = waiting ? waitingSince ?? io.now().getTime() : undefined;
        if (waiting && (io.now().getTime() - waitingSince! >= grace || !await monitorArmed(filesForDir(dir)))) {
          // Delivery or a new prompt may have raced the first observation.
          if (await driverAllowed(stateRoot(io.env), 'claude', 'watcher', false) && await unread() > 0 && await idle() && await owns()
            && parentAlive(parent) && io.now().getTime() < deadline) {
            io.stderr.write(NOTICE);
            state = 'woke';
            return 2;
          }
        }
        if (state === 'failing') { state = 'armed'; await finish!(); state = 'exited'; }
      } catch (error) {
        // Keep listening through transient storage errors; status shows "failing" meanwhile.
        if (state !== 'failing') {
          state = 'failing';
          try { io.stderr.write(`khala: wake watcher error (${(error as NodeJS.ErrnoException).code ?? 'unknown'}); retrying.\n`); } catch { /* Logging must not stop listening. */ }
          try { await finish!(); } catch { /* Retry next poll. */ }
        }
      }
      await sleep(Math.min(poll, Math.max(0, deadline - io.now().getTime())));
    }
    state = 'expired';
  } catch { /* A watcher error must never become a wake prompt. */ }
  finally {
    if (finish) { try { await finish(); } catch { /* Storage failure must not become a wake prompt. */ } }
    if (temporary) { try { await fs.unlink(temporary); } catch { /* Best effort. */ } }
  }
  return 0;
}
export default async function run(stdin: string, argv: readonly string[]): Promise<number> {
  return watch(stdin, argv);
}
