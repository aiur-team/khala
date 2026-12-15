import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { build, preview, type PreviewServer } from 'vite';
import { chromium, type Browser, type Page } from '@playwright/test';

const here = dirname(fileURLToPath(import.meta.url));
const harnessRoot = join(here, 'browser-harness');

const distance = (page: Page) => page.locator('.timeline__list').evaluate(list => list.scrollHeight - list.scrollTop - list.clientHeight);
const settle = (page: Page, ms = 600) => page.waitForTimeout(ms);
/** Every frame's distance from the end while `action` and its background work run. */
async function maxDistanceDuring(page: Page, action: () => Promise<unknown>): Promise<number> {
  // A string, so the transpiler cannot add helpers the page does not have.
  await page.evaluate(`(() => {
    const list = document.querySelector('.timeline__list');
    window.__maxDistance = 0;
    window.__sampling = true;
    const sample = () => {
      window.__maxDistance = Math.max(window.__maxDistance, list.scrollHeight - list.scrollTop - list.clientHeight);
      if (window.__sampling) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  })()`);
  await action();
  await settle(page, 1_200);
  return page.evaluate(() => {
    const w = window as unknown as { __maxDistance: number; __sampling: boolean };
    w.__sampling = false;
    return w.__maxDistance;
  });
}
/** The first row at the top of the viewport and its offset from the list's top edge. */
const topRow = (page: Page) => page.locator('.timeline__list').evaluate(list => {
  const top = list.getBoundingClientRect().top;
  const row = [...list.querySelectorAll<HTMLElement>('[data-event-id]')].find(element => element.getBoundingClientRect().bottom > top)!;
  return { id: row.dataset.eventId!, offset: row.getBoundingClientRect().top - top };
});
const rowOffset = (page: Page, id: string) => page.locator('.timeline__list').evaluate((list, eventId) => {
  const row = list.querySelector<HTMLElement>(`[data-event-id="${eventId}"]`)!;
  return row.getBoundingClientRect().top - list.getBoundingClientRect().top;
}, id);

// A 500-message channel whose history pages, like Matrix, land in the live
// timeline in batches and decrypt late. Run with the other browser specs.
test('Long channels load a bounded window, stay pinned to latest and keep the reader in place', { timeout: 150_000 }, async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'khala-timeline-scroll-dist-'));
  const chromiumProfileRoot = await mkdtemp(join('/tmp', 'khala-timeline-scroll-profile-'));
  let server: PreviewServer | undefined;
  let browser: Browser | undefined;
  try {
    await build({ root: harnessRoot, build: { outDir, emptyOutDir: true }, logLevel: 'error' });
    server = await preview({ root: harnessRoot, build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
    const url = server.resolvedUrls!.local[0]!;
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
      headless: true,
      args: ['--no-sandbox'],
      env: { ...process.env, TMPDIR: chromiumProfileRoot },
    });
    const page = await browser.newPage({ viewport: { width: 1024, height: 500 } });
    await page.goto(`${url}?busy&matrix`);
    await page.locator('[data-event-id="busy_live"]').waitFor();
    await page.waitForFunction(() => !window.__timelineHarness.hydratingBacklog());
    await settle(page, 1_500);
    const list = page.locator('.timeline__list');

    // (c) Opening fetches one page of 50, not the whole history.
    assert.equal(await page.evaluate(() => window.__timelineHarness.historyCalls()), 1, 'initial load is one page');
    assert.equal(await page.locator('[data-event-id^="busy_"]').count(), 51);
    // Opening used to backfill 500 rows and re-render them per decrypt batch: about 104,000 row renders.
    const openingRenders = await page.evaluate(() => window.__timelineHarness.reviewRenderCalls());
    assert.ok(openingRenders < 5_000, `opening rendered rows ${openingRenders} times`);
    assert.ok(await distance(page) < 2, 'opens at the latest message');

    // (a) At latest, background history, late decrypts and live rows never move the view.
    const rendersBefore = await page.evaluate(() => window.__timelineHarness.reviewRenderCalls());
    const drift = await maxDistanceDuring(page, async () => {
      await page.evaluate(() => window.__timelineHarness.loadOlder());
      await page.evaluate(() => window.__timelineHarness.showUnavailable());
      await settle(page, 100);
      await page.evaluate(() => window.__timelineHarness.decryptUnavailable());
      await page.evaluate(() => window.__timelineHarness.loadOlder());
    });
    assert.ok(drift < 2, `pinned view drifted ${drift}px from the latest message`);
    console.log(`row renders while 100 background rows land: ${await page.evaluate(() => window.__timelineHarness.reviewRenderCalls()) - rendersBefore}`);
    assert.equal(await page.getByRole('button', { name: 'Jump to latest' }).count(), 0);

    // Jump to latest from far up, then the same background work.
    await list.hover();
    await page.mouse.wheel(0, -3_000);
    await page.getByRole('button', { name: 'Jump to latest' }).waitFor();
    await page.getByRole('button', { name: 'Jump to latest' }).click();
    const afterJump = await maxDistanceDuring(page, async () => {
      // Lands while the glide is still under way.
      await page.evaluate(() => window.__timelineHarness.loadOlder());
    });
    assert.ok(await distance(page) < 2, 'jump to latest reaches the latest message despite a prepend mid-glide');
    const stuck = await maxDistanceDuring(page, async () => {
      await page.evaluate(() => window.__timelineHarness.loadOlder());
      await page.evaluate(() => window.__timelineHarness.pushLiveMessage('Live while pinned.'));
    });
    assert.ok(stuck < 2, `after jump to latest the view drifted ${stuck}px (during glide ${afterJump}px)`);

    // (b) A reader scrolled up keeps their row in place while older history prepends and decrypts.
    await list.hover();
    await page.mouse.wheel(0, -600);
    await settle(page);
    const anchor = await topRow(page);
    const callsBefore = await page.evaluate(() => window.__timelineHarness.historyCalls());
    await page.evaluate(() => window.__timelineHarness.loadOlder());
    await settle(page, 1_200);
    assert.ok(await page.evaluate(() => window.__timelineHarness.historyCalls()) > callsBefore);
    const moved = Math.abs(await rowOffset(page, anchor.id) - anchor.offset);
    assert.ok(moved < 2, `reading position moved ${moved}px across a prepend`);

    // (d) Scrolling toward the top pages older history ahead of the reader, one request at a time.
    const before = await page.evaluate(() => window.__timelineHarness.historyCalls());
    await list.evaluate(el => { el.scrollTop = Math.min(el.scrollTop, 900); });
    await list.hover();
    await page.mouse.wheel(0, -200);
    await settle(page, 300);
    await page.waitForFunction(calls => window.__timelineHarness.historyCalls() > calls, before);
    const paged = await topRow(page);
    await settle(page, 1_200);
    assert.ok(Math.abs(await rowOffset(page, paged.id) - paged.offset) < 2, 'paging keeps the reader in place');

    // A failed page retries quietly; only repeated failure offers a manual retry.
    await page.evaluate(() => window.__timelineHarness.failHistory(1));
    const beforeRetry = await page.evaluate(() => window.__timelineHarness.historyCalls());
    await page.evaluate(() => window.__timelineHarness.loadOlder());
    assert.equal(await page.evaluate(() => window.__timelineHarness.historyCalls()), beforeRetry + 2);
    assert.equal(await page.getByRole('button', { name: /retry/iu }).count(), 0, 'one failure stays quiet');
    await page.evaluate(() => window.__timelineHarness.failHistory(3));
    await page.evaluate(() => window.__timelineHarness.loadOlder());
    await page.getByRole('button', { name: 'Retry loading earlier messages' }).waitFor();
    await page.getByRole('button', { name: 'Retry loading earlier messages' }).click();
    await page.getByRole('button', { name: 'Retry loading earlier messages' }).waitFor({ state: 'detached' });
  } finally {
    await browser?.close();
    await server?.close();
    await rm(outDir, { recursive: true, force: true });
    await rm(chromiumProfileRoot, { recursive: true, force: true });
  }
});
