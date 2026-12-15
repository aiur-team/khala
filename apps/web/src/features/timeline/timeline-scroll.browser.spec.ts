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

/** Row renders, by event ID, while `action` and its background work run. */
async function rowRendersDuring(page: Page, action: () => Promise<unknown>): Promise<Readonly<{ total: number; rows: Record<string, number>; commits: number; ms: number }>> {
  const before = await page.evaluate(() => ({ rows: window.__timelineHarness.rowRenders(), commits: window.__timelineHarness.commits(), ms: window.__timelineHarness.renderMs() }));
  await action();
  await settle(page, 400);
  const after = await page.evaluate(() => ({ rows: window.__timelineHarness.rowRenders(), commits: window.__timelineHarness.commits(), ms: window.__timelineHarness.renderMs() }));
  const rows = Object.fromEntries(Object.entries(after.rows).flatMap(([id, count]) => count > (before.rows[id] ?? 0) ? [[id, count - (before.rows[id] ?? 0)]] : []));
  return { total: Object.values(rows).reduce((sum, count) => sum + count, 0), rows, commits: after.commits - before.commits, ms: Math.round((after.ms - before.ms) * 10) / 10 };
}

async function withHarness(query: string, run: (page: Page) => Promise<void>): Promise<void> {
  const outDir = await mkdtemp(join(tmpdir(), 'khala-timeline-renders-dist-'));
  const chromiumProfileRoot = await mkdtemp(join('/tmp', 'khala-timeline-renders-profile-'));
  let server: PreviewServer | undefined;
  let browser: Browser | undefined;
  try {
    // The profiling build keeps `<Profiler>` counting commits in production mode.
    await build({ root: harnessRoot, build: { outDir, emptyOutDir: true }, resolve: { alias: { 'react-dom/client': 'react-dom/profiling' } }, logLevel: 'error' });
    server = await preview({ root: harnessRoot, build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
      headless: true,
      args: ['--no-sandbox'],
      env: { ...process.env, TMPDIR: chromiumProfileRoot },
    });
    const page = await browser.newPage({ viewport: { width: 1024, height: 500 } });
    await page.goto(`${server.resolvedUrls!.local[0]!}${query}`);
    await run(page);
  } finally {
    await browser?.close();
    await server?.close();
    await rm(outDir, { recursive: true, force: true });
    await rm(chromiumProfileRoot, { recursive: true, force: true });
  }
}

// A row renders only when its own data changes: opening draws each row about
// once, and updates that do not touch a row (typing, receipts, presence,
// scrolling) render none.
test('Timeline rows render only when their own data changes', { timeout: 120_000 }, async () => {
  await withHarness('?busy&matrix', async page => {
    const opened = Date.now();
    await page.locator('[data-event-id="busy_live"]').waitFor();
    await page.waitForFunction(() => !window.__timelineHarness.hydratingBacklog());
    await page.waitForTimeout(Math.max(0, 10_000 - (Date.now() - opened)));
    const first10s = await page.evaluate(() => ({ renders: window.__timelineHarness.reviewRenderCalls(), commits: window.__timelineHarness.commits(), ms: Math.round(window.__timelineHarness.renderMs()) }));
    const visible = await page.locator('[data-event-id^="busy_"]').count();
    console.log(`first 10 s: ${first10s.renders} row renders for ${visible} rows, ${first10s.commits} commits, ${first10s.ms} ms rendering`);
    // Each row once, plus a re-render when a late decrypt or a neighbour's run changes it.
    // Before rows were memoized this was 1,123: every row on each of ~22 decrypt publishes.
    assert.ok(first10s.renders <= visible * 1.5, `opening rendered rows ${first10s.renders} times for ${visible} rows`);

    const edit = await rowRendersDuring(page, () => page.evaluate(() => window.__timelineHarness.editMessage('busy_live', 'Edited busy message.')));
    console.log(`edit one row: ${edit.total} row renders, ${edit.commits} commits, ${edit.ms} ms`);
    assert.deepEqual(Object.keys(edit.rows), ['busy_live'], 'an edit renders only the edited row');
    assert.ok(edit.total <= 2);

    // A new row renders, then pops in and settles; no other row renders.
    const live = await rowRendersDuring(page, () => page.evaluate(() => window.__timelineHarness.pushLiveMessage('One more.')));
    console.log(`live arrival: ${live.total} row renders, ${live.commits} commits, ${live.ms} ms`);
    assert.deepEqual(Object.keys(live.rows).filter(id => !id.startsWith('live_')), [], `a live arrival rendered ${JSON.stringify(live.rows)}`);
    assert.ok(live.total <= 3, `a live arrival rendered ${live.total} rows`);

    const unrelated: Record<string, () => Promise<unknown>> = {
      typing: () => page.evaluate(() => window.__timelineHarness.setTypers(['Bob'])),
      'typing stops': () => page.evaluate(() => window.__timelineHarness.setTypers([])),
      'receipts or presence': () => page.evaluate(() => window.__timelineHarness.rerenderParent()),
      'unchanged republish': () => page.evaluate(() => window.__timelineHarness.emitUnchanged()),
      composer: () => page.locator('textarea').pressSequentially('A draft'),
      scroll: async () => {
        await page.locator('.timeline__list').hover();
        await page.mouse.wheel(0, -300);
      },
    };
    for (const [name, action] of Object.entries(unrelated)) {
      const result = await rowRendersDuring(page, action);
      console.log(`${name}: ${result.total} row renders, ${result.commits} commits, ${result.ms} ms`);
      assert.equal(result.total, 0, `${name} rendered rows ${JSON.stringify(result.rows)}`);
    }
  });
});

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
