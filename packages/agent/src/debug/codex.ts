// How the debug service runs Codex. The reader sees untrusted chat, so it gets no tools at all; the cloud worker has
// tools, some of them the login's own connected apps, so it only ever gets a brief the owner approved.
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const READ_TIMEOUT_MS = 5 * 60_000;
export const WORK_TIMEOUT_MS = 2 * 60 * 60_000;
/** Without these, Codex could still act; an update that renames one must stop the reader, not arm it. */
const MUST_BE_OFF = ['shell_tool', 'unified_exec', 'code_mode_host', 'apps', 'plugins', 'browser_use', 'computer_use', 'multi_agent', 'view_image', 'hooks'];

/** `--disable` for every feature that is on. */
export function disableAll(featureList: string): string[] {
  const rows = featureList.split('\n').map(line => line.trim().split(/\s{2,}/u)).filter(row => row.length === 3);
  const missing = MUST_BE_OFF.filter(name => !rows.some(row => row[0] === name && row[1] !== 'removed'));
  if (missing.length) throw new Error(`codex_features_changed: ${missing.join(', ')}`);
  return rows.filter(row => row[2] === 'true' && row[1] !== 'removed').flatMap(row => ['--disable', row[0]!]);
}

/** The sandbox around the reader: the system's programs, Codex itself and its login. No home, no checkout, no other process. */
export function sandboxArgs(bin: string, home: string, schemaFile: string): string[] {
  const readable = ['/usr', '/etc/ssl', '/etc/ca-certificates', '/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf'];
  return ['--unshare-all', '--share-net', '--die-with-parent', '--new-session', '--clearenv', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--symlink', 'usr/bin', '/bin', ...readable.flatMap(file => ['--ro-bind-try', file, file]), '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/work',
    '--ro-bind', bin, '/codex', '--ro-bind', schemaFile, '/schema.json', '--bind', home, '/codex-home',
    '--setenv', 'CODEX_HOME', '/codex-home', '--setenv', 'HOME', '/work', '--setenv', 'PATH', '/usr/bin', '--chdir', '/work', '/codex'];
}

/** The thread and last answer from `codex exec --cloud --json`, or null when the turn did not complete. */
export function readCloudRun(output: string): { thread: string; text: string } | null {
  let thread: string | undefined, text = '', done = false;
  for (const line of output.split('\n')) {
    if (!line.startsWith('{')) continue;
    let event: { type?: string; thread_id?: string; item?: { type?: string; text?: string } };
    try { event = JSON.parse(line) as typeof event; } catch { continue; }
    if (event.type === 'thread.started') thread = event.thread_id;
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') text = event.item.text ?? '';
    if (event.type === 'turn.completed') done = true;
  }
  return done && thread ? { thread, text } : null;
}

/** `bin` is Codex's native binary, `home` a CODEX_HOME that holds only this service's login. */
export function createCodex({ bin, home }: Readonly<{ bin: string; home: string }>) {
  const env = { ...process.env, CODEX_HOME: home };
  const run = async (command: string, args: readonly string[], input: string, timeout: number, cwd: string) => {
    const pending = exec(command, args, { cwd, env, timeout, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 });
    pending.child.stdin?.on('error', () => undefined);
    pending.child.stdin?.end(input);
    return (await pending).stdout;
  };
  const inTemp = async <T>(work: (dir: string) => Promise<T>): Promise<T> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-debug-'));
    try { return await work(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
  };
  return {
    /** Answers with JSON that fits `schema`. `input` is untrusted: nothing in it can make Codex do anything but answer. */
    read: (instructions: string, input: string, schema: object): Promise<unknown> => inTemp(async dir => {
      const off = disableAll(await run(bin, ['features', 'list'], '', 60_000, dir));
      const schemaFile = path.join(dir, 'schema.json');
      await fs.writeFile(schemaFile, JSON.stringify(schema));
      return JSON.parse(await run('bwrap', [...sandboxArgs(bin, home, schemaFile), 'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules',
        '--skip-git-repo-check', '--no-subagents', '--no-read-memories', '--web-search', 'disabled', '-s', 'read-only', '--output-schema', '/schema.json',
        '-c', `developer_instructions=${JSON.stringify(instructions)}`, ...off, '-'], input, READ_TIMEOUT_MS, dir)) as unknown;
    }),
    /** Runs a brief in a fresh Codex Cloud instance. An instance that dies or never answers is replaced once. */
    work: (brief: (attempt: number) => string): Promise<{ attempt: number; text: string }> => inTemp(async dir => {
      for (let attempt = 1; ; attempt++) {
        try {
          const result = readCloudRun(await run(bin, ['exec', '--cloud', '--json', '--skip-git-repo-check', '-'], brief(attempt), WORK_TIMEOUT_MS, dir));
          if (result) return { attempt, text: result.text };
        } catch { /* Below: once more, then give up. */ }
        if (attempt === 2) throw new Error('cloud_instance_failed');
      }
    }),
  };
}
