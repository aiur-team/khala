import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { build, preview, type PreviewServer } from 'vite';
import { chromium, type Browser, type Page } from '@playwright/test';

const harnessRoot = join(dirname(fileURLToPath(import.meta.url)), 'browser-harness');
const DETAIL = 'Deploy commit 1a2b3c4 to production.\n\n- restarts the web service\n- no database change';

/** Set APPROVALS_SHOTS to a folder to keep screenshots. */
async function shot(page: Page, name: string) {
  if (process.env.APPROVALS_SHOTS) await page.screenshot({ path: join(process.env.APPROVALS_SHOTS, `${name}.png`) });
}
const ask = (page: Page) => page.evaluate(detail => window.__timelineHarness.pushEvent('$ask', 'agent', { kind: 'approval_request',
  summary: 'Deploy the login fix to production', data: { to: '@alice:s', detail, about: 'recent_1' } }), DETAIL);

test('an approval request can be read, traced and answered by the person asked only', { timeout: 120_000 }, async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'khala-approvals-dist-'));
  let server: PreviewServer | undefined;
  let browser: Browser | undefined;
  try {
    await build({ root: harnessRoot, build: { outDir, emptyOutDir: true }, logLevel: 'error' });
    server = await preview({ root: harnessRoot, build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
    const url = server.resolvedUrls!.local[0]!;
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
    for (const [theme, width] of [['dark', 390], ['light', 390], ['dark', 1024], ['light', 1024]] as const) {
      const page = await browser.newPage({ viewport: { width, height: 700 } });
      await page.goto(`${url}?approvals&theme=${theme}`);
      await page.locator('[data-event-id="recent_1"]').waitFor();
      await ask(page);
      const card = page.getByRole('region', { name: 'Approval request: Deploy the login fix to production' });
      const bar = page.getByRole('button', { name: '1 approval waiting' });
      await bar.click();
      await card.waitFor();
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-event-id')), '$ask');
      await shot(page, `${theme}-${width}-waiting`);
      await card.getByText('Full request').click();
      assert.equal(await card.locator('pre').innerText(), DETAIL);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll');
      const box = (await card.boundingBox())!;
      assert.ok(box.x >= 0 && box.x + box.width <= width, 'the card fits');
      await shot(page, `${theme}-${width}-detail`);
      await card.getByRole('button', { name: 'Show in channel' }).click();
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-event-id')), 'recent_1');
      // A decision by anyone else changes nothing.
      await page.evaluate(() => window.__timelineHarness.pushEvent('$forged', 'agent', { kind: 'approval', summary: 'Approved by Alice', data: { request: '$ask', decision: 'approved' } }));
      assert.equal(await page.getByText('Approved by Alice').count(), 0);
      await card.getByRole('button', { name: 'Approve' }).click();
      await card.getByRole('alert').getByText('Your answer was not sent. Try again.').waitFor();
      await card.getByRole('button', { name: 'Approve' }).click();
      await card.getByRole('status').getByText('Approved by you').waitFor();
      assert.equal(await card.getByRole('button', { name: /Approve|Deny/ }).count(), 0);
      assert.equal(await bar.count(), 0);
      await shot(page, `${theme}-${width}-approved`);
      await page.close();
    }
    const other = await browser.newPage({ viewport: { width: 390, height: 700 } });
    await other.goto(`${url}?approvals=other&theme=light`);
    await other.locator('[data-event-id="recent_1"]').waitFor();
    await ask(other);
    await other.getByText('Waiting for Alice').waitFor();
    assert.equal(await other.getByRole('button', { name: /^(Approve|Deny)$|approval waiting/ }).count(), 0);
    await shot(other, 'light-390-other');
  } finally {
    await browser?.close();
    await server?.close();
    await rm(outDir, { recursive: true, force: true });
  }
});
