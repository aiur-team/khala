import * as vscode from 'vscode';
import { boundSessionDirs, harnessFor } from './bind';
import { stateRoot, WAKE_REQUEST_FILE } from './composition/wake';
import { companionReport, companionState, statusText, writeCompanionReport } from './status';
import { handleWakeRequest, hasSubmitCommand, type EditorApi } from './submit';
import { watchFiles } from './watch';

export const POLL_MS = 2_000;

export type CompanionHost = EditorApi & {
  appName: string;
  version: string;
  env: NodeJS.ProcessEnv;
  folders(): string[];
  setStatus(text: string, tooltip: string): void;
};
export type Companion = { tick(): Promise<void>; dispose(): Promise<void> };

/** Reads and writes Khala state files only; the KD1 audit in extension.test.ts keeps it that way. */
export function startCompanion(host: CompanionHost, pollMs = POLL_MS): Companion {
  const root = stateRoot(host.env);
  const harness = harnessFor(host.appName);
  const watchers = new Map<string, { dispose(): void }>();
  let dirs: string[] = [];
  let commandOk = false;
  let stopped = false;
  let running: Promise<void> | undefined;
  let again = false;
  const run = async () => {
    // Chat commands can register after activation, so keep probing until one appears.
    commandOk ||= await hasSubmitCommand(host);
    dirs = await boundSessionDirs(root, harness, host.folders());
    for (const [dir, watcher] of watchers) if (!dirs.includes(dir)) { watcher.dispose(); watchers.delete(dir); }
    for (const dir of dirs) if (!watchers.has(dir)) watchers.set(dir, watchFiles(dir, [WAKE_REQUEST_FILE], () => void tick()));
    const capability = { commandOk, focused: host.window.state.focused };
    for (const dir of dirs) {
      await writeCompanionReport(dir, companionReport(capability, host.appName, host.version, new Date()));
      await handleWakeRequest(host, root, harness, dir);
    }
    const { text, tooltip } = statusText(await companionState(root, harness, dirs, capability));
    host.setStatus(text, tooltip);
  };
  const tick = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (running) { again = true; return running; }
    running = (async () => {
      do {
        again = false;
        try { await run(); } catch { /* A broken state file must not stop the next tick. */ }
      } while (again && !stopped);
    })().finally(() => { running = undefined; });
    return running;
  };
  const timer = setInterval(() => void tick(), pollMs);
  timer.unref?.();
  void tick();
  return {
    tick,
    async dispose() {
      stopped = true;
      clearInterval(timer);
      await running;
      for (const watcher of watchers.values()) watcher.dispose();
      const at = new Date();
      for (const dir of dirs) {
        try { await writeCompanionReport(dir, { ok: false, reason: 'companion_missing', editor: host.appName, version: host.version, at: at.toISOString() }); }
        catch { /* The session directory may be gone. */ }
      }
    },
  };
}

let companion: Companion | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 0);
  item.name = 'Khala idle wake';
  item.show();
  companion = startCompanion({
    commands: vscode.commands, window: vscode.window, appName: vscode.env.appName, version: vscode.version, env: process.env,
    folders: () => (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath),
    setStatus: (text, tooltip) => { item.text = text; item.tooltip = tooltip; },
  });
  context.subscriptions.push(item,
    vscode.window.onDidChangeWindowState(() => void companion?.tick()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void companion?.tick()));
}

export async function deactivate(): Promise<void> {
  await companion?.dispose();
  companion = undefined;
}
