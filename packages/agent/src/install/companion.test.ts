import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { COMPANION_EXTENSION_ID, onPath, runCompanionInstall, type CompanionInstallDeps } from './companion';
import { runInstall } from './main';

let root: string, bin: string, vsix: string, out: string[], err: string[];
let run: ReturnType<typeof vi.fn<NonNullable<CompanionInstallDeps['run']>>>;
const deps = (): CompanionInstallDeps => ({ env: { PATH: bin }, platform: 'linux', vsix, run,
  stdout: line => { out.push(line); }, stderr: line => { err.push(line); } });
const editor = async (name: string) => { await fs.writeFile(path.join(bin, name), '#!/bin/sh\n', { mode: 0o755 }); };
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-install-companion-'));
  bin = path.join(root, 'bin');
  vsix = path.join(root, 'khala-companion.vsix');
  await fs.mkdir(bin);
  await fs.writeFile(vsix, 'PK');
  out = []; err = [];
  run = vi.fn(() => ({ status: 0, output: '' }));
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it.skipIf(process.platform === 'win32')('installs into whichever editor CLI is on PATH, without opening it', async () => {
  await editor('cursor');
  expect(await runCompanionInstall([], deps())).toBe(0);
  expect(run).toHaveBeenCalledExactlyOnceWith(path.join(bin, 'cursor'), ['--install-extension', vsix, '--force']);
  await editor('code');
  run.mockClear();
  expect(await runCompanionInstall([], deps())).toBe(0);
  expect(run.mock.calls.map(([file]) => path.basename(file))).toEqual(['code', 'cursor']);
  run.mockClear();
  expect(await runCompanionInstall(['--editor', 'code'], deps())).toBe(0);
  expect(run.mock.calls.map(([file]) => path.basename(file))).toEqual(['code']);
});

it.skipIf(process.platform === 'win32')('names the missing editor and runs nothing', async () => {
  expect(await runCompanionInstall([], deps())).toBe(1);
  expect(err.join('\n')).toMatch(/neither `code` \(VS Code\) nor `cursor` \(Cursor\) is on PATH/u);
  await editor('code');
  expect(await runCompanionInstall(['--editor', 'cursor'], deps())).toBe(1);
  expect(err.at(-1)).toMatch(/`cursor` is not on PATH; in Cursor run "Shell Command: Install 'cursor' command in PATH"/u);
  expect(run).not.toHaveBeenCalled();
});

it.skipIf(process.platform === 'win32')('reinstalls idempotently and uninstalls, tolerating an absent extension', async () => {
  await editor('code');
  expect(await runCompanionInstall([], deps())).toBe(0);
  expect(await runCompanionInstall([], deps())).toBe(0);
  expect(run.mock.calls).toEqual([[path.join(bin, 'code'), ['--install-extension', vsix, '--force']],
    [path.join(bin, 'code'), ['--install-extension', vsix, '--force']]]);
  run.mockReturnValue({ status: 1, output: `Extension '${COMPANION_EXTENSION_ID}' is not installed.` });
  expect(await runCompanionInstall(['--uninstall'], deps())).toBe(0);
  expect(run).toHaveBeenLastCalledWith(path.join(bin, 'code'), ['--uninstall-extension', COMPANION_EXTENSION_ID]);
  expect(out.at(-1)).toBe('removed the Khala companion from VS Code');
  run.mockReturnValue({ status: 1, output: 'boom' });
  expect(await runCompanionInstall([], deps())).toBe(1);
  expect(err.at(-1)).toBe('khala: code --install-extension failed: boom');
});

it.skipIf(process.platform === 'win32')('refuses a missing package and unknown flags', async () => {
  await editor('code');
  expect(await runCompanionInstall([], { ...deps(), vsix: path.join(root, 'missing.vsix') })).toBe(1);
  expect(await runCompanionInstall(['--editor', 'vim'], deps())).toBe(1);
  expect(err.at(-1)).toBe('usage: khala install companion [--editor code|cursor] [--uninstall]');
  expect(run).not.toHaveBeenCalled();
});

it('finds Windows command shims through PATHEXT', async () => {
  await fs.writeFile(path.join(bin, 'code.CMD'), '');
  expect(onPath('code', { Path: bin, PATHEXT: '.EXE;.CMD' }, 'win32')).toBe(path.join(bin, 'code.CMD'));
  expect(onPath('code', { PATH: bin }, 'linux')).toBeUndefined();
});

it('is reachable as `khala install companion`', async () => {
  const stderr = vi.fn();
  expect(await runInstall(['companion', '--bogus'], { stderr })).toBe(1);
  expect(stderr).toHaveBeenCalledWith('usage: khala install companion [--editor code|cursor] [--uninstall]');
});
