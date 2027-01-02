import * as fs from 'node:fs/promises';
import { watch as watchDirectory, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { monitorStorage, monitorStorageCandidates } from './monitor-storage';
import { readCursor, readEntries, unwoken, type Cursor } from './inbox';
import { readListeningMode } from './mode';
import { isWakeEntry, mentions, wakesAgent } from './events/receive';
import { listChannels } from './channels';
import { readJson, readWatcherStatus, sessionFiles, stateRoot, TERMINAL_SESSION_DETAILS, writeJsonAtomic, SESSION_ID_PATTERN, type SessionFiles } from './state';
import { readActivity } from './activity';
import { driverAllowed, readWakeState, wakeLine } from './wake/shared';
import { MUSE_WAKE_REQUEST, type MuseWakeRequest } from './wake/muse-monitor';
import { qwenInboundAllowed } from './wake/qwen-socket';
import { readWakeSettings } from './wake/shared';

const MARKER = 'monitor.json';
const OBSERVATION = 'monitor-cursor.json';
const TICK_MS = 2_000;
/** Like the hooks: a turn whose activity is older has probably ended without a Stop (Esc). */
const STALE_BUSY_MS = 120_000;
/** A restart, a network problem or a computer waking from sleep looks disconnected for a moment. */
const RECONNECT_GRACE_MS = 5 * 60_000;
const NONCE_PATTERN = /^[a-f0-9-]{36}$/;
const leaseFile = (dir: string, nonce: string) => path.join(dir, `monitor-${nonce}.json`);
type Observation = { userId: string; roomId: string; count: number; lastEventId: string | null };
type Owner = { nonce: string; pid: number; heartbeatAt?: string; startedAt?: number };
export async function monitorOwner(files: SessionFiles): Promise<Owner | undefined> {
  const owners: Owner[] = [];
  for (const dir of monitorStorageCandidates(files)) {
    const owner = await readJson<Owner>(path.join(dir, MARKER));
    if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || typeof owner.nonce !== 'string' || !NONCE_PATTERN.test(owner.nonce)) continue;
    const lease = await readJson<Owner>(leaseFile(dir, owner.nonce));
    if (lease?.nonce !== owner.nonce) continue;
    if (lease.heartbeatAt !== undefined) {
      const age = Date.now() - Date.parse(lease.heartbeatAt);
      if (Number.isFinite(age) && age >= 0 && age < 60_000) owners.push(owner);
      continue;
    }
    try { process.kill(owner.pid, 0); owners.push(owner); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') owners.push(owner); }
  }
  return owners.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];
}
export async function monitorArmed(files: SessionFiles): Promise<boolean> {
  return !!await monitorOwner(files);
}
function channelLabel(name: string): string {
  return Array.from(name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim()).slice(0, 80).join('');
}

/** Observe, never acknowledge: the delivery hook owns the shared inbox cursor. */
export async function watchSession(files: SessionFiles, io: {
  write: (line: string) => void;
  signal: AbortSignal;
  untilMessage?: boolean;
  harness?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  reconnectGraceMs?: number;
  stderr?: (line: string) => void;
}): Promise<number> {
  const nonce = randomUUID();
  let storage = files.dir;
  const env = io.env ?? process.env;
  const qwen = io.harness === 'qwen';
  const wakeAllowed = async () => {
    if (!qwen) return true;
    const wake = await readWakeSettings(stateRoot(env));
    return await qwenInboundAllowed(env) && !wake.off['qwen/socket'] && !wake.off['qwen/background-shell'];
  };
  const watchers: FSWatcher[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  let dirty = false;
  let done = false;
  let emittedRequest: string | undefined;
  let code = 0;
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  const isFinal = (reason: string) => reason === 'superseded' || TERMINAL_SESSION_DETAILS.some(detail => detail === reason);
  const stop = (exit = 0, reason = 'stopped') => {
    if (done) return;
    done = true; code = exit; for (const w of watchers) w.close(); clearInterval(timer);
    if ((!qwen || exit !== 0) && !(io.untilMessage && exit === 0)) io.stderr?.(`khala watch: stopped (${reason}). ${exit === 2 && !isFinal(reason)
      ? 'Call status, and re-arm once Khala is connected.' : 'Do not re-arm.'}`);
    finish();
  };
  let lastHeartbeat = 0;
  let lostAt: number | undefined;
  const errorReason = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EROFS') return 'monitor_storage_read_only';
    if (code === 'EACCES' || code === 'EPERM') return 'state_access_denied';
    return error instanceof Error && error.message === 'unsafe_monitor_directory' ? 'unsafe_monitor_directory' : 'state_unreadable';
  };
  const abort = () => stop();
  try {
    const status = await readWatcherStatus(files);
    const initialSession = await readJson<{ userId: string; roomId: string }>(files.session);
    if (!['connected', 'send_failed'].includes(status?.state ?? '')
      || (!initialSession && !(await listChannels(files)).length)) {
      if (io.untilMessage) io.stderr?.('khala watch: not joined; run khala join before waiting for a message.');
      stop(2, status?.detail ?? status?.state ?? 'session_missing'); return 2;
    }
    storage = await monitorStorage(files);
    const storageDirs = new Map([[files.dir, storage]]);
    const observationDir = async (target: SessionFiles) => {
      let dir = storageDirs.get(target.dir);
      if (!dir) { dir = await monitorStorage(target); storageDirs.set(target.dir, dir); }
      return dir;
    };
    const initialDelivered = new Map<string, { identity: string; cursor: Cursor }>();
    const seedBaseline = async (target: SessionFiles, session: { userId: string; roomId: string }) => {
      initialDelivered.set(target.dir, {
        identity: JSON.stringify([session.roomId, session.userId]), cursor: await readCursor(target),
      });
    };
    // Seed before publishing ownership, even when the legacy inbox does not exist yet.
    if (initialSession) await seedBaseline(files, initialSession);
    for (const channel of await listChannels(files)) {
      const session = await readJson<{ userId: string; roomId: string }>(channel.files.session);
      if (session) await seedBaseline(channel.files, session);
    }
    const evaluate = async () => {
      /** False while disconnected; stops once that is final or has lasted too long. */
      const connected = async () => {
        if ((await monitorOwner(files))?.nonce !== nonce) { stop(2, 'superseded'); return false; }
        const status = await readWatcherStatus(files);
        if (['connected', 'send_failed'].includes(status?.state ?? '')) { lostAt = undefined; return true; }
        const reason = status?.detail ?? status?.state ?? 'status_missing';
        lostAt ??= Date.now();
        if (isFinal(reason) || Date.now() - lostAt >= (io.reconnectGraceMs ?? RECONNECT_GRACE_MS) || !(await listChannels(files)).length) stop(2, reason);
        return false;
      };
      if (Date.now() - lastHeartbeat >= 15_000) {
        lastHeartbeat = Date.now();
        await writeJsonAtomic(leaseFile(storage, nonce), { nonce, pid: process.pid, heartbeatAt: new Date(lastHeartbeat).toISOString() });
      }
      if (!await connected() || !await wakeAllowed()) return;
      for (const channel of await listChannels(files)) {
        const target = channel.files;
        const session = await readJson<{ userId: string; roomId: string }>(target.session);
        const status = await readWatcherStatus(target);
        if (!session || session.roomId !== channel.roomId || typeof session.userId !== 'string'
          || !['connected', 'send_failed'].includes(status?.state ?? '')) continue;
        const identity = JSON.stringify([session.roomId, session.userId]);
        if (initialDelivered.get(target.dir)?.identity !== identity) {
          await seedBaseline(target, session);
        }
        const mode = await readListeningMode(target);
        const entries = await readEntries(target);
        const observed = await readJson<Observation>(path.join(await observationDir(target), OBSERVATION));
        const position = observed?.userId === session.userId && observed?.roomId === session.roomId
          && Number.isSafeInteger(observed.count) && observed.count >= 0 && observed.count <= entries.length
          && (observed.count === 0 || entries[observed.count - 1]?.eventId === observed.lastEventId) ? observed.count : 0;
        const baseline = initialDelivered.get(target.dir)!.cursor;
        // A same-identity rejoin can reset its inbox; an old numeric offset alone
        // must never hide the first messages in the new inbox generation.
        const initialCount = baseline.deliveredCount === 0
          || entries[baseline.deliveredCount - 1]?.eventId === baseline.lastDeliveredEventId ? baseline.deliveredCount : 0;
        // Skip what a hook or `read` has shown since, unless the cursor belongs to an earlier inbox.
        const cursor = await readCursor(target);
        const valid = cursor.deliveredCount === 0 || entries[cursor.deliveredCount - 1]?.eventId === cursor.lastDeliveredEventId;
        const waiting = valid ? new Set((await unwoken(target)).map(entry => entry.eventId)) : undefined;
        const fresh = entries.slice(Math.max(initialCount, position)).filter(entry => !waiting || waiting.has(entry.eventId));
        const latestMode = await readListeningMode(target);
        const latestSession = await readJson<{ userId: string; roomId: string }>(target.session);
        const latestStatus = await readWatcherStatus(target);
        if (!await connected() || !await wakeAllowed()) return;
        if (latestSession?.userId !== session.userId || latestSession?.roomId !== session.roomId
          || !['connected', 'send_failed'].includes(latestStatus?.state ?? '')) continue;
        const messages = fresh.filter(entry => isWakeEntry(entry) && entry.sender !== session.userId
          && entry.roomId === session.roomId);
        if (io.harness !== 'muse' && !done && mode !== 'mute' && latestMode !== 'mute'
          && messages.some(entry => wakesAgent(entry, latestMode, latestStatus?.displayName))) {
          if (io.harness === 'claude' && mode === 'steer' && latestMode === 'steer') {
            // The hook after the next tool call, or Stop, brings the text; a line now would only announce it. Checked again each tick.
            const activity = await readActivity(files);
            if (activity.state === 'busy' && Date.now() - Date.parse(activity.updatedAt) < STALE_BUSY_MS) continue;
          }
          const count = messages.filter(entry => mentions(entry, latestStatus?.displayName)).length;
          io.write(`khala: ${messages.length} new message${messages.length === 1 ? '' : 's'} in #${channelLabel(latestStatus?.channelName ?? channel.channelName ?? 'channel')} (${count} mentions you)\n`);
          if (qwen || io.untilMessage) { stop(); return; }
        }
        // Observation is independent of delivery and may live in private temporary storage.
        // Recheck identity before persisting so leaving A never writes into another join.
        if (position !== entries.length && !done && await connected()
          && JSON.stringify(await readJson(target.session)) === JSON.stringify(latestSession)) {
          try {
            await writeJsonAtomic(path.join(await observationDir(target), OBSERVATION), {
              userId: session.userId, roomId: session.roomId, count: entries.length, lastEventId: entries.at(-1)?.eventId ?? null,
            });
          } catch (error) {
            if (await readJson(target.session)) throw error;
          }
        }
      }
      if (io.harness === 'muse' && !done && await connected()) {
        const request = await readJson<MuseWakeRequest>(path.join(files.dir, MUSE_WAKE_REQUEST));
        const now = (io.now ?? Date.now)();
        const wakeNonce = typeof request?.line === 'string' ? /\(k-([a-f0-9]{8})\)$/.exec(request.line)?.[1] : undefined;
        if (request?.owner === nonce && wakeNonce && wakeLine(wakeNonce) === request.line
          && request.line !== emittedRequest && now >= request.at && now < request.deadline
          && await driverAllowed(stateRoot(io.env ?? process.env), 'muse', 'monitor', false)
          && !(await readWakeState(files.dir)).monitor?.disabled
          && (await readActivity(files)).state === 'idle') {
          const channels = await listChannels(files);
          let eligible = false;
          for (const channel of channels) {
            const channelMode = await readListeningMode(channel.files);
            if (channelMode === 'mute') continue;
            const session = await readJson<{ userId: string }>(channel.files.session);
            const status = await readWatcherStatus(channel.files);
            if (!['connected', 'send_failed'].includes(status?.state ?? '')) continue;
            eligible ||= (await unwoken(channel.files))
              .some(entry => entry.sender !== session?.userId && wakesAgent(entry, channelMode, status?.displayName));
          }
          const activity = await readActivity(files);
          if (eligible && await connected() && activity.state === 'idle') {
            const epoch = activity.updatedAt;
            const dedupFile = path.join(storage, 'monitor-wake-observed.json');
            const observed = await readJson<{ epoch: string }>(dedupFile);
            if (observed?.epoch === epoch) return;
            await writeJsonAtomic(dedupFile, { epoch, line: request.line });
            io.write(request.line + '\n');
            emittedRequest = request.line;
          }
        }
      }
    };
    const notify = () => {
      if (done) return;
      dirty = true;
      if (running) return;
      running = (async () => {
        do { dirty = false; await evaluate(); } while (dirty && !done);
      })().catch(error => stop(3, errorReason(error))).finally(() => { running = undefined; if (dirty && !done) notify(); });
    };
    let published = false;
    // Watch the directory rather than an inode: status/mode/session use atomic rename.
    // Recursive, so channel subdirectories wake the scan too. Node's recursive Linux watcher
    // loses repeat atomic renames of top-level files, so the top level also gets a plain watch.
    const onChange = (_event: string, filename: string | Buffer | null) => {
      if (published && (filename === null || [MARKER, MUSE_WAKE_REQUEST, 'inbox.jsonl', 'cursor.json', 'mode.json', 'session.json', 'status.json', 'activity.json'].includes(path.basename(String(filename))))) notify();
    };
    watchers.push(watchDirectory(files.dir, onChange), watchDirectory(files.dir, { recursive: true }, onChange));
    for (const w of watchers) w.on('error', error => stop(3, errorReason(error)));
    lastHeartbeat = Date.now();
    await writeJsonAtomic(leaseFile(storage, nonce), { nonce, pid: process.pid, heartbeatAt: new Date(lastHeartbeat).toISOString() });
    await writeJsonAtomic(path.join(storage, MARKER), { nonce, pid: process.pid, startedAt: Date.now() });
    published = true;
    // Fallback tick for missed fs events, the lease heartbeat and Muse request deadlines.
    // Each scan re-reads every inbox, so a fast tick is a busy loop on a large inbox.
    timer = setInterval(notify, TICK_MS);
    io.signal.addEventListener('abort', abort, { once: true });
    if (io.signal.aborted) stop(); else notify();
    await finished;
    await running;
    return code;
  } catch (error) {
    stop(3, errorReason(error));
    return 3;
  } finally {
    clearInterval(timer);
    for (const w of watchers) w.close();
    io.signal.removeEventListener('abort', abort);
    // Remove only this generation's lease; comparing then unlinking the shared marker
    // could erase a replacement that races cleanup. The marker alone is not liveness.
    await fs.unlink(leaseFile(storage, nonce)).catch(error => {
      if (!['ENOENT', 'EACCES', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    });
  }
}

/** The loaded plugin's own launcher pins its version; a bare `khala` on PATH may be another install (#1383). */
export function claudeWatchCommand(sessionId: string, env: NodeJS.ProcessEnv): string {
  const root = env.CLAUDE_PLUGIN_ROOT;
  return `${root ? `'${path.join(root, 'bin', 'khala').replaceAll("'", "'\\''")}'` : 'khala'} watch --harness claude --session ${sessionId}`;
}

export const WATCH_USAGE = 'usage: khala watch [--until-message] [--harness <id>] [--session <id>]';

export default async function run(argv: readonly string[]): Promise<number> {
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0]!)) { console.log(WATCH_USAGE); return 0; }
  const invalid = (reason: string) => { console.error(`khala: ${reason}\n${WATCH_USAGE}`); return 1; };
  const untilMessage = argv.includes('--until-message');
  if (argv.filter(arg => arg === '--until-message').length > 1) return invalid('invalid_arguments');
  const args = argv.filter(arg => arg !== '--until-message');
  // Explicit session id also works when Claude does not export its id to Monitor.
  if (args.length !== 0 && !(args.length === 2 && ['--session', '--harness'].includes(args[0]!))
    && !(args.length === 4 && args[0] === '--harness' && args[2] === '--session')) return invalid('invalid_arguments');
  const { resolveHarness, resolveSessionId } = await import('./mcp/session-id');
  const { adapterFor } = await import('./harness');
  const harness = resolveHarness(args, process.env);
  if (harness === 'invalid' || !adapterFor(harness)?.codec) return invalid('invalid_harness');
  const index = args.indexOf('--session');
  const id = index === -1 ? await resolveSessionId(harness, undefined, process.env) : args[index + 1];
  if (!id) return invalid('session_unknown');
  if (!SESSION_ID_PATTERN.test(id)) return invalid('invalid_session_id');
  const files = sessionFiles(harness, id, process.env);
  // A newer Claude session in this folder owns the agent; a stale Monitor must not take its watch.
  if (harness === 'claude' && await (await import('./folder-agent')).supersededHarness(files.dir).catch(() => false)) {
    console.error('khala watch: stopped (superseded). Do not re-arm.');
    return 2;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try { return await watchSession(files, { write: line => { process.stdout.write(line); }, signal: controller.signal, harness, env: process.env, untilMessage, stderr: line => { process.stderr.write(line + '\n'); } }); }
  finally { process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop); }
}
