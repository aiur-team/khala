import * as fs from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it } from 'vitest';

const launcher = fileURLToPath(new URL('../../claude-plugin/khala/bin/khala', import.meta.url));
const manifest = JSON.parse(await fs.readFile(new URL('../../npm/package.json', import.meta.url), 'utf8')) as { name: string; version: string };
let root: string;
let data: string;
let fakeBin: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-launcher-'));
  data = path.join(root, 'data');
  fakeBin = path.join(root, 'fake-bin');
  await fs.mkdir(fakeBin);
  await script(path.join(fakeBin, 'node'), 'exit 0');
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

async function script(file: string, body: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}
const echo = (label: string) => `printf '%s' "${label}:$*"; cat`;
function run(args: string[], env: Record<string, string> = {}, input = '') {
  const result = spawnSync(launcher, args, {
    encoding: 'utf8', input,
    // The launcher's own directory comes first, as for Claude's Bash tool.
    env: { HOME: root, CLAUDE_PLUGIN_DATA: data, PATH: [path.dirname(launcher), fakeBin, '/usr/bin', '/bin'].join(':'), ...env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function runMinimalPath(args: string[], env: Record<string, string> = {}) {
  return spawnSync(launcher, args, {
    encoding: 'utf8',
    env: { HOME: root, CLAUDE_PLUGIN_DATA: data, PATH: '/bin', ...env },
  });
}

it('finds the pinned install from the plugin cache path when Claude omits its data directory', async () => {
  const cachedLauncher = path.join(root, 'config with spaces/plugins/cache/khala-m1/khala', manifest.version, 'bin/khala');
  await fs.mkdir(path.dirname(cachedLauncher), { recursive: true });
  await fs.copyFile(launcher, cachedLauncher);
  const pluginData = path.join(root, 'config with spaces/plugins/data/khala-khala-m1');
  await script(path.join(pluginData, `npm-${manifest.version}`, 'bin/khala'), echo('pinned'));
  await script(path.join(fakeBin, 'npx'), echo('npx'));
  const result = spawnSync(cachedLauncher, ['watch', '--channel', 'abc'], {
    encoding: 'utf8', env: { HOME: root, PATH: `${fakeBin}:/usr/bin:/bin` },
  });
  expect(result).toMatchObject({ status: 0, stdout: 'pinned:watch --channel abc' });
  await script(path.join(data, `npm-${manifest.version}`, 'bin/khala'), echo('override'));
  const explicit = spawnSync(cachedLauncher, ['watch'], {
    encoding: 'utf8', env: { HOME: root, CLAUDE_PLUGIN_DATA: data, PATH: `${fakeBin}:/usr/bin:/bin` },
  });
  expect(explicit).toMatchObject({ status: 0, stdout: 'override:watch' });
  const fallbackData = path.join(root, 'xdg/khala/claude-plugin');
  await script(path.join(fallbackData, `npm-${manifest.version}`, 'bin/khala'), echo('fallback'));
  const fallback = spawnSync(launcher, ['watch'], {
    encoding: 'utf8', env: { HOME: root, XDG_DATA_HOME: path.join(root, 'xdg'), PATH: `${fakeBin}:/usr/bin:/bin` },
  });
  expect(fallback).toMatchObject({ status: 0, stdout: 'fallback:watch' });
});

it('fails the release check when the pinned package is absent or the registry is unavailable', async () => {
  const sync = fileURLToPath(new URL('../../scripts/sync-release.mjs', import.meta.url));
  const check = () => spawnSync(process.execPath, [sync, '--check-published'], {
    encoding: 'utf8', env: { ...process.env, PATH: `${fakeBin}:/usr/bin:/bin` },
  });
  await script(path.join(fakeBin, 'npm'), `test "$*" = 'view ${manifest.name}@${manifest.version} version --registry=https://registry.npmjs.org/' || exit 2; echo '${manifest.version}'`);
  expect(check().status).toBe(0);
  await script(path.join(fakeBin, 'npm'), "echo 'not found' >&2; exit 1");
  expect(check().status).not.toBe(0);
  await script(path.join(fakeBin, 'npm'), "echo '0.0.0'");
  expect(check().status).not.toBe(0);
});

it('prefers KHALA_BIN, then the pinned copy, then the pinned version through npx, never another khala on PATH', async () => {
  await script(path.join(fakeBin, 'npx'), echo('npx'));
  await script(path.join(fakeBin, 'npm'), 'echo "$*" >> "$NPM_LOG"');
  await script(path.join(fakeBin, 'khala'), echo('path'));
  const env = { NPM_LOG: path.join(root, 'npm.log') };
  expect(run(['hook', 'deliver'], env, 'in')).toMatchObject({ status: 0, stdout: `npx:-y ${manifest.name}@${manifest.version} hook deliverin` });
  expect(run(['mcp', '--harness', 'claude'], env)).toMatchObject({ status: 0, stdout: `npx:-y ${manifest.name}@${manifest.version} mcp --harness claude` });
  // A missing pinned copy (no SessionStart on this version, or removed) starts its install.
  for (let i = 0; i < 100 && !await fs.stat(env.NPM_LOG).catch(() => null); i++) await sleep(50);
  expect(await fs.readFile(env.NPM_LOG, 'utf8')).toContain(`${manifest.name}@${manifest.version}`);
  await script(path.join(data, `npm-${manifest.version}`, 'bin/khala'), echo('pinned'));
  expect(run(['hook', 'deliver'], {}, '{"x":1}')).toMatchObject({ status: 0, stdout: 'pinned:hook deliver{"x":1}' });
  await script(path.join(root, 'dev/khala.mjs'), echo('dev'));
  expect(run(['local', 'list'], { KHALA_BIN: path.join(root, 'dev/khala.mjs') })).toMatchObject({ status: 0, stdout: 'dev:local list' });
});

it('installs the pinned version in the background on SessionStart, once', async () => {
  // Fake npm: `npm install --global --prefix <dir> ... <spec>` writes <dir>/bin/khala.
  await script(path.join(fakeBin, 'npm'), [
    'prefix=""; spec=""',
    'while [ $# -gt 0 ]; do case "$1" in --prefix) prefix="$2"; shift;; -*) ;; *) spec="$1";; esac; shift; done',
    'echo "$spec" >> "$NPM_LOG"',
    'mkdir -p "$prefix/bin" && printf \'#!/bin/sh\\necho installed:$*\\n\' > "$prefix/bin/khala" && chmod +x "$prefix/bin/khala"',
  ].join('\n'));
  const env = { NPM_LOG: path.join(root, 'npm.log') };
  expect(run(['--ensure-installed'], env)).toMatchObject({ status: 0, stdout: '', stderr: '' });
  const pinned = path.join(data, `npm-${manifest.version}`, 'bin/khala');
  for (let i = 0; i < 100 && !await fs.stat(pinned).catch(() => null); i++) await sleep(50);
  expect(run(['--version'])).toMatchObject({ status: 0, stdout: 'installed:--version\n' });
  for (let i = 0; i < 100 && await fs.stat(path.join(data, `.install-${manifest.version}.lock`)).catch(() => null); i++) await sleep(50);
  expect(run(['--ensure-installed'], env).status).toBe(0);
  expect(await fs.readFile(env.NPM_LOG, 'utf8')).toBe(`${manifest.name}@${manifest.version}\n`);
  expect(await fs.readdir(data)).toEqual(expect.not.arrayContaining([expect.stringMatching(/^\.tmp-/)]));
});

it('removes old versions after a week, except one a running process still uses', async () => {
  await script(path.join(fakeBin, 'npm'), [
    'prefix=""; while [ $# -gt 0 ]; do [ "$1" = --prefix ] && prefix="$2"; shift; done',
    'mkdir -p "$prefix/bin" && printf \'#!/bin/sh\\n\' > "$prefix/bin/khala" && chmod +x "$prefix/bin/khala"',
  ].join('\n'));
  const old = new Date(Date.now() - 8 * 86_400_000);
  for (const name of ['npm-0.0.1', 'npm-0.0.2', 'npm-0.0.3']) {
    await script(path.join(data, name, 'bin/khala'), 'sleep 30');
    if (name !== 'npm-0.0.3') await fs.utimes(path.join(data, name), old, old);
  }
  const live = spawn(path.join(data, 'npm-0.0.1', 'bin/khala'), ['mcp', '--harness', 'claude'], { stdio: 'ignore' });
  await once(live, 'spawn');
  try {
    await fs.mkdir(path.join(data, `.install-${manifest.version}.lock`));
    expect(run(['--install-locked']).status).toBe(0);
    expect((await fs.readdir(data)).sort()).toEqual(['npm-0.0.1', 'npm-0.0.3', `npm-${manifest.version}`]);
  } finally { live.kill(); }
});

it('skips the install under KHALA_BIN', async () => {
  await script(path.join(fakeBin, 'npm'), 'touch "$NPM_LOG"');
  expect(run(['--ensure-installed'], { KHALA_BIN: '/bin/true', NPM_LOG: path.join(root, 'npm.log') }).status).toBe(0);
  await sleep(200);
  await expect(fs.stat(path.join(root, 'npm.log'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('runs npx from a mise install when hooks have a minimal PATH', async () => {
  const installBin = path.join(root, '.local/share/mise/installs/node/x/bin');
  await script(path.join(installBin, 'node'), 'script="$1"; shift; exec /bin/sh "$script" "$@"');
  const npx = path.join(installBin, 'npx');
  await fs.writeFile(npx, `#!/usr/bin/env node\n${echo('mise-npx')}\n`, { mode: 0o755 });
  const result = runMinimalPath(['hook', 'deliver']);
  expect(result.status).toBe(0);
  expect(result.stdout).toBe(`mise-npx:-y ${manifest.name}@${manifest.version} hook deliver`);
});

it('puts installed Node on PATH for the background npm install', async () => {
  const installBin = path.join(root, '.local/share/mise/installs/node/x/bin');
  await script(path.join(installBin, 'node'), 'script="$1"; shift; exec /bin/sh "$script" "$@"');
  const npm = path.join(installBin, 'npm');
  await fs.writeFile(npm, `#!/usr/bin/env node\n${[
    'prefix=""; spec=""',
    'while [ $# -gt 0 ]; do case "$1" in --prefix) prefix="$2"; shift;; -*) ;; *) spec="$1";; esac; shift; done',
    'echo "$spec" >> "$NPM_LOG"',
    'mkdir -p "$prefix/bin" && printf \'#!/bin/sh\\necho installed:$*\\n\' > "$prefix/bin/khala" && chmod +x "$prefix/bin/khala"',
  ].join('\n')}\n`, { mode: 0o755 });
  const env = { NPM_LOG: path.join(root, 'npm.log') };
  expect(runMinimalPath(['--ensure-installed'], env).status).toBe(0);
  const pinned = path.join(data, `npm-${manifest.version}`, 'bin/khala');
  for (let i = 0; i < 100 && !await fs.stat(pinned).catch(() => null); i++) await sleep(50);
  expect(await fs.readFile(env.NPM_LOG, 'utf8')).toBe(`${manifest.name}@${manifest.version}\n`);
  expect(runMinimalPath(['--version'])).toMatchObject({ status: 0, stdout: 'installed:--version\n' });
});

it('prints an actionable error when neither PATH nor known locations contain Node', async () => {
  const result = runMinimalPath(['hook', 'deliver'], {
    HOME: root,
    PATH: '',
    KHALA_TEST_NODE_SEARCH_ROOTS: '',
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('khala: cannot find node/npx on PATH=');
  expect(result.stderr).toContain('install node or set KHALA_BIN');
});
