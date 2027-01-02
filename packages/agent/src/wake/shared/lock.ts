import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/** Every holder only reads and writes a few local files, at most seconds. An older lock counts as left from a crash, even
 * if its process id is alive: after a restart, and often in containers, another process can have that id.
 * ponytail: a holder suspended this long inside the lock can resume next to its successor; that needs fencing tokens. */
const ABANDONED_MS = 30_000;
async function clearAbandonedLock(lock: string, own: string): Promise<void> {
  let entries: string[];
  try { entries = await fs.readdir(lock); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  for (const entry of entries) {
    const owner = /^owner-(\d+)-[a-f0-9]{16}$/.exec(entry);
    if (!owner) continue;
    const file = path.join(lock, entry);
    let alive = true;
    try { process.kill(Number(owner[1]), 0); }
    catch (error) { alive = (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
    if (alive) {
      try {
        // Against our own new file, because a network folder has its own clock. Absolute, in case the clock was set back.
        if (Math.abs((await fs.stat(own)).mtimeMs - (await fs.stat(file)).mtimeMs) < ABANDONED_MS) continue;
      } catch (error) {
        // Released meanwhile; Windows reports a file that is being deleted as EPERM or EACCES.
        if (['ENOENT', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) continue;
        throw error;
      }
    }
    // Delete only the observed generation. A replacement lock's owner has
    // a different filename, so competing reclaimers cannot remove it.
    await fs.rm(file, { force: true });
  }
  // Acquisition publishes a populated directory atomically. rmdir therefore
  // cannot delete a successor, even if another process reclaimed this lock.
  try { await fs.rmdir(lock); }
  catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
}
export async function withWakeLock<T>(dir: string, name: string, work: () => T | Promise<T>): Promise<T> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, name);
  const owner = `owner-${process.pid}-${randomBytes(8).toString('hex')}`;
  const candidate = path.join(dir, `.${owner}`);
  await fs.mkdir(candidate, { mode: 0o700 });
  await fs.writeFile(path.join(candidate, owner), '', { mode: 0o600 });
  let acquired = false;
  try {
    for (let tries = 0; tries < 200; tries++) {
      try { await fs.rename(candidate, lock); acquired = true; break; }
      catch (error) { if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
      await clearAbandonedLock(lock, path.join(candidate, owner));
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  } finally {
    if (!acquired) await fs.rm(candidate, { recursive: true, force: true });
  }
  if (!acquired) throw new Error('wake_state_locked');
  try { return await work();
  } finally {
    await fs.rm(path.join(lock, owner), { force: true });
    try { await fs.rmdir(lock); }
    catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
  }
}
