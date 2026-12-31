import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { freshPage, readLiveHumanEnvironment, signIn } from './fixtures';

// Run alone on a local stack (`pnpm stack:up`, `source .khala-local/e2e.env`).
test.use({ actionTimeout: 20_000 });

test('a message its sender posts on a slow or broken connection shows once', async ({ browser }) => {
  test.setTimeout(120_000);
  const environment = readLiveHumanEnvironment();
  const context = await browser.newContext();
  try {
    const page = await freshPage(context, environment);
    await signIn(page, environment, environment.users[0]);
    await page.getByRole('button', { name: 'New channel', exact: true }).click();
    await page.getByLabel('Channel name', { exact: true }).fill(`Own message ${randomUUID().slice(0, 8)}`);
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page).toHaveURL(/\/channels\//u, { timeout: 60_000 });
    const rows = (text: string) => page.locator('.timeline__row', { hasText: text });
    /** The most copies seen at once while the send and what follows it settle. */
    const send = async (text: string) => {
      await page.getByLabel('Message', { exact: true }).fill(text);
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      let most = 0;
      for (const end = Date.now() + 5_000; Date.now() < end;) most = Math.max(most, await rows(text).count());
      return most;
    };
    await send('warm-up');
    const sends = /\/rooms\/[^/]+\/send\//u;
    await page.route(sends, async route => { await new Promise(resolve => setTimeout(resolve, 1500)); await route.continue(); });
    expect(await send('slow-message')).toBe(1);
    await page.unroute(sends);

    // The server got it, but the answer was lost: Retry reuses the same transaction and never posts a second copy.
    await page.route(sends, async route => { await route.fetch(); await route.abort(); });
    await send('lost-answer');
    await page.unroute(sends);
    const retry = page.getByRole('button', { name: /^(Retry|Check delivery)$/u });
    if (await retry.isVisible()) await retry.click();
    await expect(retry).toHaveCount(0, { timeout: 20_000 });
    await page.reload();
    await expect(rows('lost-answer')).toHaveCount(1, { timeout: 60_000 });

    // Nothing reached the server: Retry delivers it.
    await page.route(sends, route => route.abort());
    await send('never-left');
    await page.unroute(sends);
    await retry.click();
    await expect(retry).toHaveCount(0, { timeout: 20_000 });
    await page.reload();
    await expect(rows('never-left')).toHaveCount(1, { timeout: 60_000 });
  } finally { await context.close(); }
});
