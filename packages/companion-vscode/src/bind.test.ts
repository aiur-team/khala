import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { boundSessionDirs, harnessFor } from './bind';

let root: string;
const bind = async (harness: string, workspace: string, sessionDir: string) => {
  const dir = path.join(root, harness, '.by-workspace');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, createHash('sha256').update(workspace).digest('hex') + '.json'), JSON.stringify({ sessionDir, at: 'now' }));
};
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-companion-bind-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it('maps the editor to its Khala harness', () => {
  expect(harnessFor('Cursor')).toBe('cursor');
  expect(harnessFor('Visual Studio Code')).toBe('vscode');
  expect(harnessFor('Visual Studio Code - Insiders')).toBe('vscode');
});

it('binds each workspace folder to the session directory its hook last wrote', async () => {
  await bind('cursor', '/work/a', path.join(root, 'cursor', 'ws-a'));
  await bind('cursor', 'c:/users/ada/b', path.join(root, 'cursor', 'ws-b'));
  expect(await boundSessionDirs(root, 'cursor', ['/work/a/', 'C:\\Users\\Ada\\B', '/work/none']))
    .toEqual([path.join(root, 'cursor', 'ws-a'), path.join(root, 'cursor', 'ws-b')]);
  expect(await boundSessionDirs(root, 'vscode', ['/work/a'])).toEqual([]);
});

it('ignores a binding that points outside the harness state', async () => {
  await bind('cursor', '/work/a', '/etc');
  await bind('cursor', '/work/b', path.join(root, 'cursor', '.by-workspace'));
  await bind('cursor', '/work/c', path.join(root, 'vscode', 'ws-c'));
  expect(await boundSessionDirs(root, 'cursor', ['/work/a', '/work/b', '/work/c'])).toEqual([]);
});
