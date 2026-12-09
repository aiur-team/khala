import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createCompanionWakeDriver } from './companion';
import { createWakeLadder } from './ladder';
import type { WakeDriverContext } from './driver';
import { openSessionDir, saveSession, stateRoot, writeJsonAtomic } from '../state';
import { appendEntries } from '../inbox';
import { writeActivity } from '../activity';
import { wakeLine } from './shared';

let root: string;
let ctx: WakeDriverContext;
const at = Date.parse('2026-10-05T00:00:00Z');
const request = (dir: string) => path.join(dir, 'wake-request.json');
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-companion-driver-'));
  const env = { XDG_STATE_HOME: root };
  ctx = { files: await openSessionDir('cursor', 'ws-companion', env), sessionId: 'ws-companion', harness: 'cursor', env, signal: new AbortController().signal, now: at };
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it('is available only while the companion reports ok, and names its reason otherwise', async () => {
  const driver = createCompanionWakeDriver();
  expect(driver).toMatchObject({ id: 'companion', rung: 3, optIn: true, minIdleMs: 30_000, deadlineMs: 10_000 });
  expect(await driver.available(ctx)).toBe(false);
  expect(await driver.unavailableReason?.(ctx)).toBe('companion_missing');
  await writeJsonAtomic(path.join(ctx.files.dir, 'companion.json'), { ok: false, reason: 'companion_waiting_for_unfocus', editor: 'Cursor', version: '1.99.3', at: 'now' });
  expect(await driver.available(ctx)).toBe(false);
  expect(await driver.unavailableReason?.(ctx)).toBe('companion_waiting_for_unfocus');
  await writeJsonAtomic(path.join(ctx.files.dir, 'companion.json'), { ok: true, editor: 'Cursor', version: '1.99.3', at: 'now' });
  expect(await driver.available(ctx)).toBe(true);
});

it('asks the companion only with consent, idle, a waking mode and unread peer messages', async () => {
  await writeJsonAtomic(path.join(ctx.files.dir, 'companion.json'), { ok: true, editor: 'Visual Studio Code', version: '1.99.0', at: 'now' });
  await saveSession(ctx.files, { homeserver: 'https://example.test', roomId: 'room', userId: 'self', accessToken: 'token', deviceId: 'd' });
  await writeActivity(ctx.files, 'idle', () => new Date(at - 31_000));
  const loop = createWakeLadder({ files: ctx.files, harness: 'cursor', sessionId: ctx.sessionId, env: ctx.env,
    drivers: [createCompanionWakeDriver()], pollMs: 100_000, now: () => at });
  const nothing = async () => {
    await loop.poll();
    await expect(fs.stat(request(ctx.files.dir))).rejects.toMatchObject({ code: 'ENOENT' });
  };
  try {
    await nothing(); // zero unread
    await appendEntries(ctx.files, [{ eventId: 'peer', roomId: 'room', ts: 'now', sender: 'peer', senderLabel: 'peer', senderKind: 'human', body: 'hello', kind: 'message' }]);
    await nothing(); // no consent
    await writeJsonAtomic(path.join(stateRoot(ctx.env), 'wake-settings.json'), { consent: { 'cursor/companion': { at: 'now' } }, off: {} });
    await writeJsonAtomic(ctx.files.mode, { mode: 'async' });
    await nothing();
    await writeJsonAtomic(ctx.files.mode, { mode: 'sync' });
    await writeActivity(ctx.files, 'busy', () => new Date(at - 31_000));
    await nothing();
    await writeActivity(ctx.files, 'idle', () => new Date(at - 31_000));
    await loop.poll();
    const written = JSON.parse(await fs.readFile(request(ctx.files.dir), 'utf8'));
    expect(written).toEqual({ nonce: expect.stringMatching(/^[a-f0-9]{8}$/), line: wakeLine(written.nonce), at, deadline: at + 10_000 });
    if (process.platform !== 'win32') expect((await fs.stat(request(ctx.files.dir))).mode & 0o777).toBe(0o600);
    const journal = JSON.parse(await fs.readFile(path.join(ctx.files.dir, 'wake-journal.json'), 'utf8'));
    expect(journal.attempts).toEqual([expect.objectContaining({ nonce: written.nonce, driver: 'companion', deadline: at + 10_000 })]);
  } finally { await loop.stop(); }
});
