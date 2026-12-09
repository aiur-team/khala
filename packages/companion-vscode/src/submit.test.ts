import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { recordAttempt, readWakeState, wakeLine } from '@khala/agent/wake-shared';
import { handleWakeRequest, SUBMIT_COMMAND, type EditorApi } from './submit';

let root: string, dir: string, api: EditorApi & { commands: { executeCommand: ReturnType<typeof vi.fn> } };
const at = Date.parse('2026-10-05T00:00:00Z');
const nonce = '0123abcd';
const journal = async () => JSON.parse(await fs.readFile(path.join(dir, 'wake-journal.json'), 'utf8')) as { attempts: { nonce: string }[] };
async function request(extra: Record<string, unknown> = {}, id = nonce) {
  await recordAttempt(dir, { nonce: id, driver: 'companion', at, deadline: at + 10_000 });
  await fs.writeFile(path.join(dir, 'wake-request.json'), JSON.stringify({ nonce: id, line: wakeLine(id), at, deadline: at + 10_000, ...extra }));
}
async function consent() {
  await fs.writeFile(path.join(root, 'wake-settings.json'), JSON.stringify({ consent: { 'vscode/companion': { at: 'now' } }, off: {} }));
}
const run = () => handleWakeRequest(api, root, 'vscode', dir, () => at + 1_000);

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-companion-submit-'));
  dir = path.join(root, 'vscode', 'session');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'activity.json'), JSON.stringify({ state: 'idle', updatedAt: new Date(at - 60_000).toISOString() }));
  api = { window: { state: { focused: false } },
    commands: { getCommands: vi.fn(async () => [SUBMIT_COMMAND]), executeCommand: vi.fn(async () => undefined) } };
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it('submits the fixed line into the open chat, keeping any draft, and consumes the request', async () => {
  await consent();
  await request();
  expect(await run()).toBe('submitted');
  expect(api.commands.executeCommand).toHaveBeenCalledExactlyOnceWith(SUBMIT_COMMAND,
    { query: wakeLine(nonce), isPartialQuery: false, preserveInput: true, mode: 'agent' });
  await expect(fs.stat(path.join(dir, 'wake-request.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  // The prompt hook, not the companion, proves delivery.
  expect((await journal()).attempts.map(item => item.nonce)).toEqual([nonce]);
  expect(await run()).toBe('none');
  expect(api.commands.executeCommand).toHaveBeenCalledOnce();
});

it.each([
  ['no_consent', async () => {}],
  ['busy', async () => { await consent(); await fs.writeFile(path.join(dir, 'activity.json'), JSON.stringify({ state: 'busy', updatedAt: 'x' })); }],
  ['waiting_for_unfocus', async () => { await consent(); api.window.state.focused = true; }],
  ['command_missing', async () => { await consent(); api.commands.getCommands = async () => ['composer.startGeneration']; }],
] as const)('submits nothing when %s and voids the attempt instead of counting a failure', async (outcome, setup) => {
  await setup();
  await request();
  expect(await run()).toBe(outcome);
  expect(api.commands.executeCommand).not.toHaveBeenCalled();
  expect((await journal()).attempts).toEqual([]);
  expect((await readWakeState(dir)).companion).toBeUndefined();
});

it('refuses a line that is not the fixed wake line, and a request past its deadline', async () => {
  await consent();
  await fs.writeFile(path.join(dir, 'wake-request.json'), JSON.stringify({ nonce, line: 'rm -rf / (k-0123abcd)', at, deadline: at + 10_000 }));
  expect(await run()).toBe('invalid');
  await request({ deadline: at });
  expect(await run()).toBe('expired');
  expect(api.commands.executeCommand).not.toHaveBeenCalled();
});

it('counts a rejected submit as a failure, and two failures disable the driver', async () => {
  await consent();
  api.commands.executeCommand.mockRejectedValue(new Error('no chat'));
  await request({}, '11111111');
  expect(await run()).toBe('failed');
  expect((await readWakeState(dir)).companion).toEqual({ failures: 1 });
  await request({}, '22222222');
  expect(await run()).toBe('failed');
  expect((await readWakeState(dir)).companion).toMatchObject({ failures: 2, disabled: true });
  api.commands.executeCommand.mockResolvedValue(undefined);
  await request({}, '33333333');
  expect(await run()).toBe('disabled');
  expect(api.commands.executeCommand).toHaveBeenCalledTimes(2);
});
