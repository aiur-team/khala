import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withWakeLock } from './lock';

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-lock-')); });
afterEach(() => fs.rm(dir, { recursive: true, force: true }));
/** A lock left by a crash whose process id now belongs to a live process (this one). */
async function leftover(ageMs: number): Promise<void> {
  const owner = path.join(dir, 'x.lock', `owner-${process.pid}-0123456789abcdef`);
  await fs.mkdir(path.dirname(owner));
  await fs.writeFile(owner, '');
  const at = new Date(Date.now() - ageMs);
  await fs.utimes(owner, at, at);
}
it.each([['old', 31_000], ['dated in the future by a clock change', -31_000]])('takes over a lock that is %s, although its process id is alive', async (_name, age) => {
  await leftover(age);
  expect(await withWakeLock(dir, 'x.lock', () => 'done')).toBe('done');
  expect(await fs.readdir(dir)).toEqual([]);
});
it('respects a recent lock of a live process', async () => {
  await leftover(5_000);
  await expect(withWakeLock(dir, 'x.lock', () => 'done')).rejects.toThrow('wake_state_locked');
}, 15_000);
it('respects a recent lock when the clock of this computer differs from that of the folder', async () => {
  await leftover(0);
  const real = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(real + 60_000);
  try { await expect(withWakeLock(dir, 'x.lock', () => 'done')).rejects.toThrow('wake_state_locked'); } finally { clock.mockRestore(); }
}, 15_000);
it('lets only one of many callers at a time past an old lock', async () => {
  await leftover(31_000);
  let inside = 0, most = 0;
  await Promise.all(Array.from({ length: 10 }, () => withWakeLock(dir, 'x.lock', async () => {
    most = Math.max(most, ++inside);
    await new Promise(resolve => setTimeout(resolve, 5));
    inside--;
  })));
  expect(most).toBe(1);
});
