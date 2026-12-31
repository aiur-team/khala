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
    const rows = page.locator('.timeline__row');
    const delivered = (text: string) => page.locator('.timeline__row:not(.timeline__row--pending)', { hasText: text });
    const unreadable = page.getByText('Message unavailable on this device.');
    const send = async (text: string) => {
      await page.getByLabel('Message', { exact: true }).fill(text);
      await page.getByRole('button', { name: 'Send', exact: true }).click();
    };
    /** The most copies seen at once while a send settles; an unreadable row counts as a copy. */
    const mostCopies = async (text: string, ms: number) => {
      let most = 0;
      for (const end = Date.now() + ms; Date.now() < end;) most = Math.max(most, await rows.filter({ hasText: text }).count() + await unreadable.count());
      return most;
    };
    const sends = /\/rooms\/[^/]+\/send\//u;
    await page.route(sends, async route => { await new Promise(resolve => setTimeout(resolve, 1500)); await route.continue(); });
    await send('slow-message');
    expect(await mostCopies('slow-message', 4_000)).toBe(1);
    await expect(delivered('slow-message')).toHaveCount(1);
    await page.unroute(sends);

    const retry = page.getByRole('button', { name: /^(Retry|Check delivery)$/u });
    // First the request never leaves; then it arrives but its answer is lost. Retry must deliver exactly one of each.
    for (const [text, reaches] of [['never-left', false], ['lost-answer', true]] as const) {
      await page.route(sends, async route => { if (reaches) await route.fetch(); await route.abort(); });
      await send(text);
      await page.waitForTimeout(2_000);
      await page.unroute(sends);
      // The live sync may already have settled the message whose answer was lost.
      if (!reaches || await retry.isVisible()) await retry.click();
      await expect(delivered(text)).toHaveCount(1, { timeout: 20_000 });
      await expect(retry).toHaveCount(0);
    }
    await expect(unreadable).toHaveCount(0);
    await page.reload();
    for (const text of ['slow-message', 'never-left', 'lost-answer']) await expect(delivered(text)).toHaveCount(1, { timeout: 60_000 });
  } finally { await context.close(); }
});
