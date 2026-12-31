import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { ownerMatrixUserId } from '../../../apps/control/src/composition/human/matrix-identity';
import { freshPage, readLiveHumanEnvironment, signIn } from '../human/fixtures';

const agentPackage = fileURLToPath(new URL('../../../packages/agent', import.meta.url));
const git = (...args: string[]) => execFileSync('git', args, { stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.test',
  GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.test' } });
async function send(page: Page, text: string) {
  await page.getByLabel('Message', { exact: true }).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('.timeline__row:not(.timeline__row--pending)', { hasText: text }).first()).toBeVisible({ timeout: 30_000 });
}

test.use({ actionTimeout: 15_000 });

test('the Debug switch adds an agent that answers only a mention, files bugs and fixes nothing before the owner approves', async ({ browser }) => {
  test.setTimeout(300_000);
  const environment = readLiveHumanEnvironment();
  const home = await mkdtemp(path.join(os.tmpdir(), 'khala-debug-'));
  const calls = path.join(home, 'calls');
  // Stand-ins for the commands that reach outside: each records its arguments and input.
  const bin = path.join(home, 'bin');
  await mkdir(path.join(home, 'todo/scripts'), { recursive: true });
  await mkdir(bin);
  const record = `#!/bin/sh\nprintf '%s ' "$(basename "$0")" "$@" | tr '\\n' ' ' >> ${calls}\ncat | tr '\\n' ' ' >> ${calls}\necho >> ${calls}\n`;
  const triage = { kind: 'bug', title: 'Page goes blank', body: 'It goes blank. cc @someone', reply: 'Thanks, that is a Khala bug.', issue: null };
  const features = ['shell_tool', 'unified_exec', 'code_mode_host', 'apps', 'plugins', 'browser_use', 'computer_use', 'multi_agent', 'view_image', 'hooks'].map(name => `${name}  stable  true`).join('\\n');
  const cloud = [{ type: 'thread.started', thread_id: 't' }, { type: 'item.completed', item: { type: 'agent_message', text: 'Fixed the blank page.' } }, { type: 'turn.completed' }].map(item => JSON.stringify(item)).join('\\n');
  // `codex` itself runs only to list features and in the cloud; the reader runs it inside `bwrap`.
  for (const [file, output] of [
    [path.join(bin, 'codex'), `case "$*" in "features list") printf '${features}\\n';; *--cloud*) printf '${cloud}\\n';; esac`],
    [path.join(bin, 'bwrap'), `echo '${JSON.stringify(triage)}'`],
    [path.join(bin, 'gh'), `case "$*" in *"issue list"*) echo '[]';; *"issue create"*) echo 'https://github.com/o/r/issues/77';; *issues/77*) echo '${JSON.stringify({ title: 'Page goes blank', body: 'It goes blank.', state: 'open' })}';;
      *branches/debug-77-*) echo '{"commit":{"sha":"abc"}}';; *compare/main...abc*) echo '{"ahead_by":1,"commits":[],"files":[{"filename":"infra/x","additions":1,"deletions":0}]}';; esac`],
    [path.join(bin, 'notify-send'), ''], [path.join(home, 'todo/scripts/todo.py'), 'echo added >> "$(dirname "$0")/../todos.json"'],
  ] as const) { await writeFile(file, record + output); await chmod(file, 0o755); }
  await writeFile(path.join(home, 'todo/todos.json'), '');
  for (const name of ['todo']) {
    git('init', '-q', '--bare', '-b', 'main', path.join(home, `${name}.git`));
    const checkout = path.join(home, name);
    git('init', '-q', '-b', 'main', checkout);
    git('-C', checkout, 'config', 'user.name', 'T');
    git('-C', checkout, 'config', 'user.email', 't@example.test');
    git('-C', checkout, 'remote', 'add', 'origin', path.join(home, `${name}.git`));
    git('-C', checkout, 'add', '-A');
    git('-C', checkout, 'commit', '-qm', 'start', '--allow-empty');
    git('-C', checkout, 'push', '-qu', 'origin', 'main');
  }
  let host: ChildProcess | undefined;
  let hostLog = '';
  const startHost = async (owners: string[]) => {
    host?.kill();
    const config = path.join(home, 'config.json');
    await writeFile(config, JSON.stringify({ origin: environment.appOrigin, homeserver: environment.homeserverOrigin,
      password: process.env.KHALA_E2E_DEBUG_HOST_PASSWORD, owners,
      repo: 'o/r', codex: { bin: path.join(bin, 'codex'), home: path.join(home, 'codex') }, todo: path.join(home, 'todo') }));
    hostLog = '';
    host = spawn(process.execPath, ['--conditions=khala-source', '--import', 'tsx', 'src/debug/host.ts'], { cwd: agentPackage,
      env: { ...process.env, KHALA_DEBUG_CONFIG: config, XDG_STATE_HOME: path.join(home, 'state'), PATH: `${bin}:${process.env.PATH}` } });
    for (const stream of [host.stdout!, host.stderr!]) stream.on('data', (chunk: Buffer) => { hostLog += chunk; });
    await expect.poll(() => hostLog, { timeout: 30_000 }).toContain('listening');
  };
  const called = async () => (await readFile(calls, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const context = await browser.newContext();
  try {
    await startHost([]);
    const page = await freshPage(context, environment);
    await signIn(page, environment, environment.users[0]);
    await page.getByRole('button', { name: 'New channel', exact: true }).click();
    await page.getByLabel('Channel name', { exact: true }).fill(`Debug ${randomBytes(4).toString('hex')}`);
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page).toHaveURL(/\/channels\//u);
    await send(page, 'Before debug');

    // One click: no link, no confirmation.
    const debug = page.getByRole('switch', { name: 'Debug' });
    await page.getByRole('button', { name: 'Channel settings' }).click();
    await debug.click();
    await expect(debug).toBeEnabled({ timeout: 60_000 });
    await expect(debug).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');

    await send(page, 'Khala-Debug should ignore this, and so should @agents');
    const reported = `blank-${randomUUID()}`;
    await send(page, `@Khala-Debug the page goes blank ${reported}`);
    await expect(page.locator('.timeline__row', { hasText: 'owner has been asked' })).toBeVisible({ timeout: 60_000 });
    const first = await called();
    expect(first.filter(line => line.startsWith('bwrap '))).toHaveLength(1);
    const asked = first.find(line => line.startsWith('bwrap '))!;
    expect(asked).toContain(reported);
    expect(first.find(line => line.includes('issue create'))).toMatch(/--label human:todo .*cc @\u200bsomeone/u);
    expect(first.some(line => line.startsWith('todo.py add') && line.includes('issues/77'))).toBe(true);

    // The same person as Khala's owner, after a restart: the channel is still there, and nothing starts before they approve it.
    const ownerId = await page.evaluate(() => Object.keys(localStorage).find(key => key.startsWith('khala.matrix.device.v1:'))!.split(':').slice(1).join(':'));
    const owner = ownerMatrixUserId(ownerId as Parameters<typeof ownerMatrixUserId>[0], environment.observer.userId.split(':').slice(1).join(':'));
    await startHost([owner]);
    await send(page, '@Khala-Debug it is blank again');
    await expect(page.locator('.timeline__row', { hasText: 'owner can approve a fix above' })).toBeVisible({ timeout: 90_000 });
    const cloudRuns = async () => (await called()).filter(line => line.startsWith('codex exec --cloud'));
    expect(await cloudRuns()).toHaveLength(0);

    // The request survives a restart. The approved brief goes to one cloud run, without the chat, and a protected file is refused before a pull request exists.
    await startHost([owner]);
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.locator('.timeline__row', { hasText: 'touches files only' })).toBeVisible({ timeout: 120_000 });
    const runs = await cloudRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toContain('It goes blank.');
    expect(runs[0]).not.toContain('it is blank again');
    expect((await called()).some(line => /pr create|pr merge|workflow run/u.test(line))).toBe(false);

    await page.getByRole('button', { name: 'Channel settings' }).click();
    await debug.click();
    await expect(debug).toBeEnabled({ timeout: 60_000 });
    await expect(debug).toHaveAttribute('aria-checked', 'false');
  } catch (error) {
    console.log(hostLog);
    throw error;
  } finally {
    host?.kill();
    await context.close();
    await rm(home, { recursive: true, force: true });
  }
});
