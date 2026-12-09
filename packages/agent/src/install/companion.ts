import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundle } from '../bundle';

/** `<publisher>.<name>` of the staged .vsix manifest (packages/companion-vscode/scripts/build.mjs). */
export const COMPANION_EXTENSION_ID = 'khala.khala-companion';
export const EDITORS = { code: 'VS Code', cursor: 'Cursor' } as const;
export type Editor = keyof typeof EDITORS;
const USAGE = 'usage: khala install companion [--editor code|cursor] [--uninstall]';

/** The published package ships the .vsix beside khala.mjs; a checkout uses the companion's own build. */
export function companionVsix(): string {
  return fileURLToPath(bundle ? new URL('./khala-companion.vsix', import.meta.url)
    : new URL('../../../companion-vscode/dist/khala-companion.vsix', import.meta.url));
}

export function onPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const windows = platform === 'win32';
  const exts = windows ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  for (const dir of (env.PATH ?? env.Path ?? '').split(windows ? ';' : ':')) {
    if (!dir) continue;
    for (const ext of exts) {
      const file = path.join(dir, name + ext);
      try { accessSync(file, windows ? constants.F_OK : constants.X_OK); return file; } catch { /* next */ }
    }
  }
  return undefined;
}

export type CompanionInstallDeps = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  vsix?: string;
  /** Runs an editor CLI; it installs or removes the extension without opening a window. */
  run?: (file: string, args: readonly string[]) => { status: number | null; output: string };
};

function defaultRun(platform: NodeJS.Platform, env: NodeJS.ProcessEnv) {
  return (file: string, args: readonly string[]) => {
    // `code.cmd` and `cursor.cmd` start only through a shell on Windows.
    const windows = platform === 'win32';
    const result = spawnSync(windows ? `"${file}"` : file, windows ? args.map(arg => `"${arg}"`) : [...args],
      { env, encoding: 'utf8', shell: windows, timeout: 120_000 });
    return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}${result.error ?? ''}` };
  };
}

/** `khala install companion`: sideloads the bundled .vsix into VS Code, Cursor or both. */
export async function runCompanionInstall(flags: readonly string[], deps: CompanionInstallDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const stdout = deps.stdout ?? (line => { process.stdout.write(line + '\n'); });
  const stderr = deps.stderr ?? (line => { process.stderr.write(line + '\n'); });
  let editor: Editor | undefined;
  let uninstall = false;
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === '--uninstall') uninstall = true;
    else if (flag === '--editor' && (flags[i + 1] === 'code' || flags[i + 1] === 'cursor')) editor = flags[++i] as Editor;
    else { stderr(USAGE); return 1; }
  }
  if (editor && !onPath(editor, env, platform)) {
    stderr(`khala: \`${editor}\` is not on PATH; in ${EDITORS[editor]} run "Shell Command: Install '${editor}' command in PATH", then run this again`);
    return 1;
  }
  const editors = editor ? [editor] : (Object.keys(EDITORS) as Editor[]).filter(name => onPath(name, env, platform));
  if (!editors.length) {
    stderr('khala: neither `code` (VS Code) nor `cursor` (Cursor) is on PATH; install the shell command from the editor\'s command palette, or pass --editor');
    return 1;
  }
  const vsix = deps.vsix ?? companionVsix();
  if (!uninstall && !existsSync(vsix)) { stderr(`khala: the companion package is missing at ${vsix}`); return 1; }
  const run = deps.run ?? defaultRun(platform, env);
  for (const name of editors) {
    // --force reinstalls the same version, so a repeated install is idempotent.
    const args = uninstall ? ['--uninstall-extension', COMPANION_EXTENSION_ID] : ['--install-extension', vsix, '--force'];
    const result = run(onPath(name, env, platform)!, args);
    if (result.status !== 0 && !(uninstall && /not installed/iu.test(result.output))) {
      stderr(`khala: ${name} ${args[0]} failed: ${result.output.trim()}`);
      return 1;
    }
    stdout(uninstall ? `removed the Khala companion from ${EDITORS[name]}`
      : `installed the Khala companion into ${EDITORS[name]}; it starts in newly opened or reloaded windows`);
  }
  return 0;
}
