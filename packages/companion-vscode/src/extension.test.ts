import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { recordAttempt, wakeLine } from '@khala/agent/wake-shared';

const host = vi.hoisted(() => ({
  item: { text: '', tooltip: '', name: '', show: () => {}, dispose: () => {} },
  state: { focused: false },
  folders: [] as { uri: { fsPath: string } }[],
  executeCommand: (() => {}) as (...args: unknown[]) => unknown,
}));
vi.mock('vscode', () => ({
  StatusBarAlignment: { Left: 1, Right: 2 },
  version: '1.99.0',
  env: { appName: 'Visual Studio Code' },
  commands: { getCommands: async () => ['workbench.action.chat.open'], executeCommand: (...args: unknown[]) => host.executeCommand(...args) },
  window: { state: host.state, createStatusBarItem: () => host.item, onDidChangeWindowState: () => ({ dispose() {} }) },
  workspace: { get workspaceFolders() { return host.folders; }, onDidChangeWorkspaceFolders: () => ({ dispose() {} }) },
}));
const { activate, deactivate } = await import('./extension');

let root: string, dir: string;
const at = Date.now();
beforeEach(async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-companion-extension-'));
  vi.stubEnv('XDG_STATE_HOME', base);
  root = path.join(base, 'khala');
  dir = path.join(root, 'vscode', 'ws-session');
  await fs.mkdir(path.join(root, 'vscode', '.by-workspace'), { recursive: true });
  await fs.mkdir(dir, { recursive: true });
  host.folders = [{ uri: { fsPath: '/work/project' } }];
  host.state.focused = false;
});
afterEach(async () => {
  await deactivate();
  vi.unstubAllEnvs();
  await fs.rm(path.dirname(root), { recursive: true, force: true });
});

it('binds the window, reports to the agent, shows status and submits a pending wake', async () => {
  await fs.writeFile(path.join(root, 'vscode', '.by-workspace', createHash('sha256').update('/work/project').digest('hex') + '.json'),
    JSON.stringify({ sessionDir: dir, at: 'now' }));
  await fs.writeFile(path.join(root, 'wake-settings.json'), JSON.stringify({ consent: { 'vscode/companion': { at: 'now' } }, off: {} }));
  await fs.writeFile(path.join(dir, 'activity.json'), JSON.stringify({ state: 'idle', updatedAt: new Date(at - 60_000).toISOString() }));
  await recordAttempt(dir, { nonce: '0123abcd', driver: 'companion', at, deadline: at + 10_000 });
  await fs.writeFile(path.join(dir, 'wake-request.json'), JSON.stringify({ nonce: '0123abcd', line: wakeLine('0123abcd'), at, deadline: at + 10_000 }));
  const submitted = vi.fn();
  host.executeCommand = submitted;
  activate({ subscriptions: [] } as never);
  await vi.waitFor(() => expect(submitted).toHaveBeenCalledWith('workbench.action.chat.open',
    { query: wakeLine('0123abcd'), isPartialQuery: false, preserveInput: true, mode: 'agent' }));
  await vi.waitFor(() => expect(host.item.text).toBe('$(bell) Khala'));
  expect(JSON.parse(await fs.readFile(path.join(dir, 'companion.json'), 'utf8'))).toMatchObject({ ok: true, editor: 'Visual Studio Code', version: '1.99.0' });
  await deactivate();
  expect(JSON.parse(await fs.readFile(path.join(dir, 'companion.json'), 'utf8'))).toMatchObject({ ok: false, reason: 'companion_missing' });
});

it('shows an unbound window without touching any session', async () => {
  activate({ subscriptions: [] } as never);
  await vi.waitFor(() => expect(host.item.tooltip).toBe('No Khala agent has joined from this window yet. Join a channel from the agent in this window, then send it one prompt.'));
  await expect(fs.stat(path.join(dir, 'companion.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('never references the clipboard, focus commands, a network port or child processes (KD1)', async () => {
  const sources: string[] = [];
  for (const name of await fs.readdir(new URL('.', import.meta.url), { recursive: true })) {
    if (name.endsWith('.ts') && !name.endsWith('.test.ts')) sources.push(await fs.readFile(new URL(name, import.meta.url), 'utf8'));
  }
  expect(sources.length).toBeGreaterThan(5);
  for (const source of sources) {
    expect(source).not.toMatch(/clipboard/iu);
    // Focus command ids (`composer.focusComposer`, `workbench.action.focus*`) and DOM-style focus calls.
    expect(source).not.toMatch(/['"]\w+\.[\w.]*focus[\w.]*['"]|\.focus\s*\(/iu);
    expect(source).not.toMatch(/node:(?:net|http|https|http2|dgram|tls|child_process)|['"](?:net|http|https|child_process)['"]/u);
  }
});
