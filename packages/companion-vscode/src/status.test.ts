import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { failAttempt, recordAttempt } from '@khala/agent/wake-shared';
import { companionReport, companionState, statusText, writeCompanionReport } from './status';

let root: string, dir: string;
const ok = { commandOk: true, focused: false };
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-companion-status-'));
  dir = path.join(root, 'cursor', 'session');
  await fs.mkdir(dir, { recursive: true });
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it('reports only editor capability and focus to the agent', () => {
  const at = new Date('2026-10-05T00:00:00Z');
  expect(companionReport(ok, 'Cursor', '1.99.3', at)).toEqual({ ok: true, editor: 'Cursor', version: '1.99.3', at: at.toISOString() });
  expect(companionReport({ commandOk: false, focused: false }, 'Cursor', '1.99.3', at)).toMatchObject({ ok: false, reason: 'companion_command_missing' });
  expect(companionReport({ commandOk: true, focused: true }, 'Cursor', '1.99.3', at)).toMatchObject({ ok: false, reason: 'companion_waiting_for_unfocus' });
});

it('walks the status-bar states from unbound to disabled after failures', async () => {
  expect(await companionState(root, 'cursor', [], ok)).toBe('unbound');
  expect(await companionState(root, 'cursor', [dir], { commandOk: false, focused: false })).toBe('unsupported');
  expect(await companionState(root, 'cursor', [dir], ok)).toBe('needs_consent');
  await fs.writeFile(path.join(root, 'wake-settings.json'), JSON.stringify({ consent: { 'cursor/companion': { at: 'now' } }, off: {} }));
  expect(await companionState(root, 'cursor', [dir], ok)).toBe('active');
  expect(await companionState(root, 'cursor', [dir], { commandOk: true, focused: true })).toBe('waiting_for_unfocus');
  for (const nonce of ['11111111', '22222222']) {
    await recordAttempt(dir, { nonce, driver: 'companion', at: 1, deadline: 2 });
    await failAttempt(dir, nonce, 3);
  }
  expect(await companionState(root, 'cursor', [dir], ok)).toBe('disabled_after_failures');
  expect(statusText('disabled_after_failures').tooltip).toBe('Idle wake was disabled after two unverified wakes. khala wake on --driver companion');
  expect(statusText('active').text).toBe('$(bell) Khala');
});

it('writes companion.json owner-only, and leaves it alone when only the time changed', async () => {
  const file = path.join(dir, 'companion.json');
  await writeCompanionReport(dir, companionReport(ok, 'Code', '1.99.0', new Date(1)));
  if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  const { ino } = await fs.stat(file);
  await writeCompanionReport(dir, companionReport(ok, 'Code', '1.99.0', new Date(2)));
  expect((await fs.stat(file)).ino).toBe(ino);
  await writeCompanionReport(dir, companionReport({ commandOk: false, focused: false }, 'Code', '1.99.0', new Date(3)));
  expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({ ok: false, reason: 'companion_command_missing' });
});
