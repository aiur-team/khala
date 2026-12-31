import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { freshPage, readLiveHumanEnvironment, signIn } from './fixtures';

// Run alone on a local stack (`pnpm stack:up`, `source .khala-local/e2e.env`).
test.use({ actionTimeout: 20_000 });

const row = (page: Page, text: string) => page.locator('.timeline__row:not(.timeline__row--pending)', { hasText: text }).first();
async function send(page: Page, text: string) {
  await page.getByLabel('Message', { exact: true }).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(row(page, text)).toBeVisible({ timeout: 30_000 });
}

test('a browser that lost its keys goes on as a new device in the same channels', async ({ browser }) => {
  test.setTimeout(120_000);
  const environment = readLiveHumanEnvironment();
  const id = randomUUID().slice(0, 8);
  const contexts = [await browser.newContext(), await browser.newContext()];
  try {
    const lost = await freshPage(contexts[0]!, environment);
    await signIn(lost, environment, environment.users[0]);
    await lost.getByRole('button', { name: 'New channel', exact: true }).click();
    await lost.getByLabel('Channel name', { exact: true }).fill(`Lost keys ${id}`);
    await lost.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(lost).toHaveURL(/\/channels\//u, { timeout: 60_000 });
    const channelUrl = lost.url();
    await send(lost, `before-${id}`);
    const other = await freshPage(contexts[1]!, environment);
    await signIn(other, environment, environment.users[0]);
    await other.goto(channelUrl);
    await expect(other.getByLabel('Message', { exact: true })).toBeEnabled({ timeout: 60_000 });

    // The browser forgot which device it was, so its remaining key store no longer matches.
    await lost.evaluate(() => { for (const key of Object.keys(localStorage)) if (key.startsWith('khala.matrix.device.v1:')) localStorage.setItem(key, 'KH_WEB_00000000000000000000000000000000'); });
    await lost.reload();
    await expect(lost.getByRole('heading', { name: 'Device keys unavailable' })).toBeVisible({ timeout: 30_000 });
    await lost.getByRole('button', { name: 'Use this browser as a new device' }).click();
    await expect(lost.getByLabel('Message', { exact: true })).toBeEnabled({ timeout: 60_000 });
    await send(other, `to-new-device-${id}`);
    await expect(row(lost, `to-new-device-${id}`)).toBeVisible({ timeout: 30_000 });
    await send(lost, `from-new-device-${id}`);
    await expect(row(other, `from-new-device-${id}`)).toBeVisible({ timeout: 30_000 });
    // The choice sticks: an ordinary reload does not ask again.
    await lost.reload();
    await expect(row(lost, `from-new-device-${id}`)).toBeVisible({ timeout: 60_000 });
  } finally { await Promise.all(contexts.map(context => context.close())); }
});
