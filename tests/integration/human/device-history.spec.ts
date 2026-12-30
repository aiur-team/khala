import { randomUUID } from 'node:crypto';
import { access, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Page } from '@playwright/test';
import type { InboxEntry } from '../../../packages/contracts/src/m1/inbox';
import { freshPage, readLiveHumanEnvironment, signIn, type LiveUser } from './fixtures';
import { startMcp } from '../agent/mcp-stdio';

const row = (page: Page, text: string) => page.locator('.timeline__row:not(.timeline__row--pending)', { hasText: text }).first();
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function send(page: Page, text: string) {
  await page.getByLabel('Message', { exact: true }).fill(text);
  await button(page, 'Send').click();
  await expect(row(page, text)).toBeVisible({ timeout: 30_000 });
}

async function openChannel(page: Page, url: string) {
  await page.goto(url);
  await expect(page.getByLabel('Message', { exact: true })).toBeEnabled({ timeout: 60_000 });
}

/** One tap on each device, then the same emoji on both. */
async function link(asking: Page, approving: Page) {
  await button(asking, 'Link this device').first().click({ timeout: 60_000 });
  await button(approving, 'Approve').click({ timeout: 60_000 });
  const emoji = (page: Page) => page.getByRole('list', { name: 'Emoji' }).innerText({ timeout: 30_000 });
  expect(await emoji(asking)).toBe(await emoji(approving));
  for (const page of [approving, asking]) await button(page, 'They match').click();
  for (const page of [approving, asking]) {
    await expect(page.getByText('Your devices are linked.')).toBeVisible({ timeout: 30_000 });
    await button(page, 'Done').click();
    await expect(button(page, 'Link another device')).toBeVisible();
  }
}

test.describe('one human, several devices', () => {
  // Each test needs an account whose first browser is the one it opens first: a freshly wiped local stack
  // (`pnpm stack:down --wipe && pnpm stack:up`, `source .khala-local/e2e.env`).
  test.use({ actionTimeout: 20_000 });
  const environment = readLiveHumanEnvironment();
  const cert = process.env.NODE_EXTRA_CA_CERTS ?? fileURLToPath(new URL('../../../.khala-local/certs/tls.crt', import.meta.url));
  let closers: (() => Promise<unknown>)[] = [];
  test.beforeEach(() => access(cert));
  test.afterEach(async () => {
    for (const close of closers) await close().catch(() => undefined);
    closers = [];
  });

  async function device(browser: Browser, user: LiveUser): Promise<Page> {
    const context = await browser.newContext();
    closers.push(() => context.close());
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: environment.appOrigin });
    const page = await freshPage(context, environment);
    await signIn(page, environment, user);
    return page;
  }

  async function createChannel(page: Page, title: string): Promise<string> {
    await button(page, 'New channel').click();
    await page.getByLabel('Channel name', { exact: true }).fill(title);
    await button(page, 'Create').click();
    await expect(page).toHaveURL(/\/channels\//u, { timeout: 60_000 });
    return page.url();
  }

  /** Adds an agent from this page's channel and returns what it can read there. */
  async function addAgent(page: Page, label: string) {
    const mcp = startMcp({ env: { ...process.env, XDG_STATE_HOME: await mkdtemp(path.join(os.tmpdir(), 'khala-agent-')),
      CLAUDE_CODE_SESSION_ID: `dev-${randomUUID()}`, NODE_EXTRA_CA_CERTS: cert } });
    closers.push(() => mcp.close());
    const roster = page.locator('#kh-head-btn');
    if (await roster.getAttribute('aria-expanded') !== 'true') await roster.click();
    await button(page, 'Channel settings').click();
    await button(page, 'Add agent').click();
    await button(page, 'Copy link').click();
    const link = await page.evaluate(() => navigator.clipboard.readText());
    await page.keyboard.press('Escape');
    const joined = await mcp.call('join', { link, label });
    expect(joined.isError).not.toBe(true);
    if (joined.structuredContent.state !== 'connected' && joined.structuredContent.autoConfirmed !== true) {
      // Confirm in another tab so the channel tab (the key holder) stays open.
      const confirm = await page.context().newPage();
      await confirm.goto(joined.structuredContent.confirmUrl as string, { waitUntil: 'commit' });
      await button(confirm, 'Approve').click({ timeout: 15_000 }).catch(() => undefined);
    }
    await expect.poll(async () => (await mcp.call('status', {})).structuredContent.state, { timeout: 120_000, intervals: [2000] }).toBe('connected');
    return {
      mcp,
      reads: (texts: string[]) => expect.poll(async () => {
        const read = await mcp.call('read', { limit: 30 });
        return ((read.structuredContent.messages as InboxEntry[] | undefined) ?? []).map(m => m.body).filter(body => texts.includes(body));
      }, { timeout: 60_000, intervals: [2000] }).toEqual(texts),
    };
  }

  test('a new device reads earlier history once a linked device approved it, and can then link devices and add agents alone', async ({ browser }) => {
    test.setTimeout(300_000);
    const id = randomUUID();
    const first = await device(browser, environment.users[0]);
    const channel = await createChannel(first, `Device ${id.slice(0, 8)}`);
    const history = [1, 2, 3].map(n => `earlier-${n}-${id}`);
    for (const text of history) await send(first, text);

    const second = await device(browser, environment.users[0]);
    await openChannel(second, channel);
    await expect(row(second, history[0]!)).toHaveCount(0);
    await link(second, first);
    for (const text of history) await expect(row(second, text), `new device shows ${text}`).toBeVisible({ timeout: 60_000 });

    await first.context().close();
    await link(await device(browser, environment.users[0]), second);
    await (await addAgent(second, 'Agent')).reads(history);
  });

  // The devices a person has at hand may both be unlinked: the browser that signed in first is gone or not theirs to open.
  test('two devices link each other when no linked one is at hand, and agents keep working', async ({ browser }) => {
    test.setTimeout(300_000);
    const id = randomUUID();
    const [before, onPhone, after, answer] = ['before', 'on-phone', 'after', 'answer'].map(text => `${text}-${id}`) as [string, string, string, string];
    const lost = await device(browser, environment.users[1]);
    const channel = await createChannel(lost, `Phones ${id.slice(0, 8)}`);
    await send(lost, before);
    const early = await addAgent(lost, 'Early');
    await early.reads([before]);
    await lost.context().close();

    const one = await device(browser, environment.users[1]);
    await openChannel(one, channel);
    await send(one, onPhone);
    // Only now: a message sent after a device signed in reaches that device without a link.
    const two = await device(browser, environment.users[1]);
    await openChannel(two, channel);
    await expect(row(two, onPhone)).toHaveCount(0);
    await link(two, one);
    await expect(row(two, onPhone), 'the other phone shows what only the first one had').toBeVisible({ timeout: 60_000 });

    // The agent that joined before the account got new keys still reads this human's devices and is read by both.
    await send(two, after);
    await early.reads([before, onPhone, after]);
    expect((await early.mcp.call('send', { text: answer })).isError).not.toBe(true);
    for (const page of [one, two]) await expect(row(page, answer)).toBeVisible({ timeout: 60_000 });

    await one.context().close();
    await (await addAgent(two, 'Late')).reads([onPhone, after]);
  });
});
