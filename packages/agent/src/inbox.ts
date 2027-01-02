import * as fs from 'node:fs/promises';
import type { InboxEntry } from '@khala/contracts/m1/inbox';
import { isWakeEntry } from './events/receive';
import { withWakeLock } from './wake/shared/lock';
import { filesForDir, readJson, StateError, stateFailure, writeJsonAtomic, type SessionFiles } from './state';

/** shownEventId: the newest entry whose content reached the agent's context (read receipts follow it, not nudges).
 * nudgedCount: async mentions before this index already earned their constant nudge. It is separate from
 * `deliveredCount` so a ping never moves the backlog cursor; a delivery past it drops it. */
/** readEventIds: entries past `deliveredCount` that `read` already showed, so hooks and wakes skip them. Shown, not handled. */
export type Cursor = { lastDeliveredEventId: string | null; deliveredCount: number; shownEventId?: string; nudgedCount?: number; readEventIds?: string[] };
const READ_IDS_MAX = 500;
const readIds = (cursor: Cursor): Set<string> => new Set(Array.isArray(cursor.readEventIds) ? cursor.readEventIds : []);
export async function readEntries(files: SessionFiles): Promise<InboxEntry[]> {
  let content: string;
  try { content = await fs.readFile(files.inbox, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new StateError('storage_failed');
  }
  const entries: InboxEntry[] = [];
  for (const line of content.split('\n').slice(0, -1)) {
    try {
      const entry = JSON.parse(line);
      if (entry && ['eventId', 'roomId', 'ts', 'sender', 'senderLabel', 'body'].every(key => typeof entry[key] === 'string')
        && ['human', 'agent', 'unknown'].includes(entry.senderKind) && ['message', 'event'].includes(entry.kind)) entries.push(entry);
    } catch { /* Corrupt records do not prevent delivery of complete valid records. */ }
  }
  return entries;
}
export async function appendEntries(files: SessionFiles, entries: readonly InboxEntry[]): Promise<InboxEntry[]> {
  // KM-143 owns the single writer. Read/filter/append is not safe across multiple writers.
  const seen = new Set((await readEntries(files)).map(entry => entry.eventId));
  const fresh = entries.filter(entry => {
    if (seen.has(entry.eventId)) return false;
    seen.add(entry.eventId);
    return true;
  });
  if (fresh.length) {
    try { await fs.appendFile(files.inbox, fresh.map(entry => JSON.stringify(entry) + '\n').join(''), { mode: 0o600, flag: 'a' }); }
    catch { throw new StateError('storage_failed'); }
  }
  return fresh;
}
export async function readCursor(files: SessionFiles): Promise<Cursor> {
  const cursor = await readJson<Cursor>(files.cursor);
  return cursor && (cursor.lastDeliveredEventId === null || typeof cursor.lastDeliveredEventId === 'string')
    && Number.isSafeInteger(cursor.deliveredCount) && cursor.deliveredCount >= 0
    ? cursor : { lastDeliveredEventId: null, deliveredCount: 0 };
}
export async function unread(files: SessionFiles): Promise<{ entries: InboxEntry[]; cursor: Cursor }> {
  const cursor = await readCursor(files);
  const entries = await readEntries(files);
  const read = readIds(cursor);
  return { entries: entries.slice(cursor.deliveredCount).filter(entry => !read.has(entry.eventId)), cursor };
}
/** Where wakes start counting: past the delivered cursor and past any mention that was already nudged. */
export function wakeStart(cursor: { deliveredCount: number; nudgedCount?: unknown }): number {
  return Math.max(cursor.deliveredCount, Number.isSafeInteger(cursor.nudgedCount) ? cursor.nudgedCount as number : 0);
}
/** Unread entries that may still wake the agent. */
export async function unwoken(files: SessionFiles): Promise<InboxEntry[]> {
  const cursor = await readCursor(files);
  const read = readIds(cursor);
  return (await readEntries(files)).slice(wakeStart(cursor)).filter(entry => !read.has(entry.eventId));
}
/** Hooks and the MCP server are separate processes that move the same cursor. */
async function withCursor<T>(files: SessionFiles, work: () => Promise<T>): Promise<T> {
  // The lock creates its folder, which must not bring back a channel that was just left.
  try {
    await fs.access(files.dir);
    return await withWakeLock(files.dir, 'cursor.lock', work);
  } catch (error) { throw stateFailure(error, files.dir); }
}
/** Records that entries up to `count` earned their nudge; the delivered cursor is left alone. A concurrent delivery wins. */
export async function markNudged(files: SessionFiles, expected: Cursor, count: number): Promise<void> {
  await withCursor(files, async () => {
    const current = await readCursor(files);
    if (current.deliveredCount !== expected.deliveredCount || current.lastDeliveredEventId !== expected.lastDeliveredEventId) return;
    await writeJsonAtomic(files.cursor, { ...current, nudgedCount: count });
  });
}
export async function unreadCounts(files: SessionFiles): Promise<{ total: number; messages: number }> {
  const { entries } = await unread(files);
  return { total: entries.length, messages: entries.filter(entry => isWakeEntry(entry)).length };
}
export async function advanceCursor(files: SessionFiles, expected: Cursor, delivered: readonly InboxEntry[], shown = false): Promise<Cursor | 'conflict'> {
  return withCursor(files, () => advance(files, expected, delivered, shown));
}
async function advance(files: SessionFiles, expected: Cursor, delivered: readonly InboxEntry[], shown: boolean): Promise<Cursor | 'conflict'> {
  const current = await readCursor(files);
  if (current.deliveredCount !== expected.deliveredCount || current.lastDeliveredEventId !== expected.lastDeliveredEventId) return 'conflict';
  if (!delivered.length) return expected;
  const entries = await readEntries(files);
  const read = readIds(current);
  let end = expected.deliveredCount;
  for (const { eventId } of delivered) {
    while (end < entries.length && entries[end]!.eventId !== eventId && read.has(entries[end]!.eventId)) end++;
    // A `read` may have shown this entry since the batch was selected.
    if (entries[end]?.eventId !== eventId || read.has(eventId)) return 'conflict';
    end++;
  }
  return moveCursor(files, current, entries, end, read, shown ? delivered[delivered.length - 1]!.eventId : current.shownEventId);
}
/** Moves to `end` and on over entries that `read` already showed. */
async function moveCursor(files: SessionFiles, current: Cursor, entries: readonly InboxEntry[], end: number, read: Set<string>, shownEventId: string | undefined): Promise<Cursor> {
  while (end < entries.length && read.has(entries[end]!.eventId)) end++;
  for (const entry of entries.slice(0, end)) read.delete(entry.eventId);
  const next: Cursor = { lastDeliveredEventId: entries[end - 1]?.eventId ?? null, deliveredCount: end, ...(shownEventId ? { shownEventId } : {}),
    ...(wakeStart(current) > end ? { nudgedCount: wakeStart(current) } : {}), ...(read.size ? { readEventIds: [...read].slice(-READ_IDS_MAX) } : {}) };
  await writeJsonAtomic(files.cursor, next);
  return next;
}
/** Records what `read` put in the agent's context. An unread gap before it stays unread; an id may come before its inbox entry. */
export async function markShown(files: SessionFiles, eventIds: readonly string[]): Promise<Cursor | undefined> {
  if (!eventIds.length) return undefined;
  return withCursor(files, async () => {
    const entries = await readEntries(files);
    const current = await readCursor(files);
    if (current.deliveredCount > entries.length) return undefined;
    await moveCursor(files, current, entries, current.deliveredCount, new Set([...readIds(current), ...eventIds]), current.shownEventId);
    return current;
  });
}
/** The reply that showed `eventIds` never arrived: they are unread again. `before` is the cursor from before they were marked. */
export async function unmarkShown(files: SessionFiles, before: Cursor, eventIds: readonly string[]): Promise<void> {
  await withCursor(files, async () => {
    const entries = await readEntries(files);
    const current = await readCursor(files);
    // A rejoin may have reset the inbox since.
    if (before.deliveredCount > 0 && entries[before.deliveredCount - 1]?.eventId !== before.lastDeliveredEventId) return;
    // Undoing an earlier read may already have moved the cursor further back.
    const from = before.deliveredCount <= current.deliveredCount ? before : current;
    const read = new Set([...entries.slice(from.deliveredCount, current.deliveredCount).map(entry => entry.eventId), ...readIds(current)]);
    const already = readIds(before);
    for (const id of eventIds) if (!already.has(id)) read.delete(id);
    await moveCursor(files, from, entries, from.deliveredCount, read, current.shownEventId);
  });
}
export async function appendInbox(dir: string, entry: InboxEntry): Promise<boolean> { return (await appendEntries(filesForDir(dir), [entry])).length === 1; }
export function unreadCount(dir: string): Promise<{ total: number; messages: number }> { return unreadCounts(filesForDir(dir)); }
