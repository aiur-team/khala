import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { ownerMatrixUserId } from '../../../apps/control/src/composition/human/matrix-identity';
import { DEBUG_HOST_LOCALPART } from '../../../packages/contracts/src/m1/harness';
import { freshPage, readLiveHumanEnvironment, signIn } from '../human/fixtures';

const agentPackage = fileURLToPath(new URL('../../../packages/agent', import.meta.url));
const git = (...args: string[]) => execFileSync('git', args, { stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.test',
  GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.test' } });
async function hostToken(homeserver: string): Promise<string> {
  const state = JSON.parse(await readFile(path.join(path.dirname(process.env.KHALA_E2E_DISPOSABLE_ENV!), 'state.json'), 'utf8')) as
    { synapsePort: number; secrets: { registrationSharedSecret: string } };
  const register = `http://127.0.0.1:${state.synapsePort}/_synapse/admin/v1/register`;
  const password = createHmac('sha256', state.secrets.registrationSharedSecret).update(DEBUG_HOST_LOCALPART).digest('hex');
  const { nonce } = await (await fetch(register)).json() as { nonce: string };
  const mac = createHmac('sha1', state.secrets.registrationSharedSecret).update(`${nonce}\0${DEBUG_HOST_LOCALPART}\0${password}\0notadmin`).digest('hex');
  const headers = { 'content-type': 'application/json' };
  // Fails harmlessly when an earlier run registered it.
  await fetch(register, { method: 'POST', headers, body: JSON.stringify({ nonce, username: DEBUG_HOST_LOCALPART, password, admin: false, mac }) });
  const login = await fetch(`${homeserver}/_matrix/client/v3/login`, { method: 'POST', headers, body: JSON.stringify({ type: 'm.login.password',
    identifier: { type: 'm.id.user', user: DEBUG_HOST_LOCALPART }, password }) });
  expect(login.ok).toBe(true);
  return (await login.json() as { access_token: string }).access_token;
}
async function send(page: Page, text: string) {
  await page.getByLabel('Message', { exact: true }).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('.timeline__row:not(.timeline__row--pending)', { hasText: text }).first()).toBeVisible({ timeout: 30_000 });
}

test.use({ actionTimeout: 15_000 });

test('the Debug switch adds an agent that answers only a mention, files bugs and fixes the owner’s', async ({ browser }) => {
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
  for (const [file, output] of [
    [path.join(bin, 'claude'), `case "$*" in *--json-schema*) echo '${JSON.stringify({ structured_output: triage })}';; *) echo 'Fixed and merged.';; esac`],
    [path.join(bin, 'gh'), `case "$*" in *"issue list"*) echo '[]';; *) echo 'https://github.com/o/r/issues/77';; esac`],
    [path.join(bin, 'notify-send'), ''], [path.join(home, 'todo/scripts/todo.py'), 'echo added >> "$(dirname "$0")/../todos.json"'],
  ] as const) { await writeFile(file, record + output); await chmod(file, 0o755); }
  await writeFile(path.join(home, 'todo/todos.json'), '');
  for (const name of ['todo', 'khala']) {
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
  const accessToken = await hostToken(environment.homeserverOrigin);
  let host: ChildProcess | undefined;
  let hostLog = '';
  const startHost = async (owners: string[]) => {
    host?.kill();
    const config = path.join(home, 'config.json');
    await writeFile(config, JSON.stringify({ origin: environment.appOrigin, homeserver: environment.homeserverOrigin, accessToken, owners,
      repo: 'o/r', checkout: path.join(home, 'khala'), todo: path.join(home, 'todo') }));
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
    expect(first.filter(line => line.startsWith('claude '))).toHaveLength(1);
    const asked = first.find(line => line.startsWith('claude '))!;
    expect(asked).toContain(reported);
    expect(first.find(line => line.includes('issue create'))).toMatch(/--label human:todo .*cc @\u200bsomeone/u);
    expect(first.some(line => line.startsWith('todo.py add') && line.includes('issues/77'))).toBe(true);

    // The same person as Khala's owner, after a restart: the channel is still there and the bug is fixed unasked.
    const ownerId = await page.evaluate(() => Object.keys(localStorage).find(key => key.startsWith('khala.matrix.device.v1:'))!.split(':').slice(1).join(':'));
    await startHost([ownerMatrixUserId(ownerId as Parameters<typeof ownerMatrixUserId>[0], environment.observer.userId.split(':').slice(1).join(':'))]);
    await send(page, '@Khala-Debug it is blank again');
    await expect(page.locator('.timeline__row', { hasText: 'Fixed and merged.' })).toBeVisible({ timeout: 90_000 });
    expect((await called()).slice(first.length).find(line => line.includes('issue create'))).not.toContain('human:todo');
    expect((await called()).slice(first.length).some(line => line.startsWith('todo.py'))).toBe(false);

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
