import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { build, preview, type PreviewServer } from 'vite';
import { chromium, type Browser } from '@playwright/test';

test('a load with several pending prompts shows one at a time, and dismissed prompts stay dismissed after reload (#1451)', { timeout: 90_000 }, async () => {
  const scratch = await mkdtemp(join(process.env.TMPDIR ?? '/tmp', 'khala-device-queue-'));
  const profile = await mkdtemp(join('/tmp', 'khala-dq-'));
  let server: PreviewServer | null = null;
  let browser: Browser | null = null;
  try {
    await build({ root: join(import.meta.dirname, 'browser-harness'),
      build: { outDir: join(scratch, 'dist'), emptyOutDir: true,
        rollupOptions: { input: join(import.meta.dirname, 'browser-harness/device-link.html') } }, logLevel: 'error' });
    server = await preview({ root: join(import.meta.dirname, 'browser-harness'),
      build: { outDir: join(scratch, 'dist') }, preview: { host: '127.0.0.1', port: 0 } });
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
      headless: true, args: ['--no-sandbox'], env: { ...process.env, TMPDIR: profile } });
    const page = await browser.newPage();
    const prompts = page.locator('.kh-devlink, .kh-cname');
    await page.goto(server.resolvedUrls!.local[0]! + 'device-link.html?queue');
    await page.locator('.kh-devlink').waitFor();
    assert.equal(await prompts.count(), 1, 'a fresh load shows only the device prompt');

    await page.getByRole('button', { name: 'Not mine' }).click();
    await page.getByRole('heading', { name: 'Your name in this channel' }).waitFor();
    assert.equal(await prompts.count(), 1, 'the name prompt follows once the device prompt is answered');
    await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
    await page.getByRole('heading', { name: 'Agent name in this channel' }).waitFor();
    assert.equal(await prompts.count(), 1);
    await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
    assert.equal(await prompts.count(), 0);

    await page.reload();
    await page.locator('.kh-head').waitFor();
    await page.waitForTimeout(200);
    assert.equal(await prompts.count(), 0, 'dismissed prompts stay dismissed after a reload');
  } finally {
    await browser?.close();
    if (server) await new Promise<void>(resolve => server!.httpServer!.close(() => resolve()));
    await rm(scratch, { recursive: true, force: true });
    await rm(profile, { recursive: true, force: true });
  }
});

test('links from the channel list with one card that fits the screen at desktop and phone widths', { timeout: 90_000 }, async () => {
  const scratch = await mkdtemp(join(process.env.TMPDIR ?? '/tmp', 'khala-device-link-'));
  const profile = await mkdtemp(join('/tmp', 'khala-dl-'));
  let server: PreviewServer | null = null;
  let browser: Browser | null = null;
  try {
    await build({ root: join(import.meta.dirname, 'browser-harness'),
      build: { outDir: join(scratch, 'dist'), emptyOutDir: true,
        rollupOptions: { input: join(import.meta.dirname, 'browser-harness/device-link.html') } }, logLevel: 'error' });
    server = await preview({ root: join(import.meta.dirname, 'browser-harness'),
      build: { outDir: join(scratch, 'dist') }, preview: { host: '127.0.0.1', port: 0 } });
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
      headless: true, args: ['--no-sandbox'], env: { ...process.env, TMPDIR: profile } });
    const shots = process.env.KHALA_DEVICE_LINK_SHOTS;
    const url = server.resolvedUrls!.local[0]! + 'device-link.html';
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const page = await browser.newPage({ viewport, deviceScaleFactor: shots ? 2 : 1 });
      const card = page.locator('.kh-devlink');
      const tap = (name: string) => page.getByRole('button', { name, exact: true }).click();
      const step = async (name: string, text: string) => {
        await card.getByText(text).waitFor();
        const box = (await card.boundingBox())!;
        assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height, `${name} fits at ${viewport.width}px`);
        assert.equal(await card.evaluate(element => element.scrollWidth <= element.clientWidth), true, `${name} is not cut off at ${viewport.width}px`);
        if (shots) await page.screenshot({ path: join(shots, `${name}-${viewport.width}.png`) });
      };

      await page.goto(`${url}?thread`);
      await page.locator('.message-text').first().waitFor();
      assert.equal(await card.count(), 0, 'an unlinked device shows no card over the messages');

      await page.goto(url);
      await tap('Link this device');
      await step('waiting', 'Open Khala on your other device and tap Approve.');
      await tap('Cancel');
      assert.equal(await card.count(), 0);

      await page.goto(`${url}?asked`);
      await step('asked', 'An iPhone signed in as you wants to link with this device.');
      await tap('Approve');
      await step('compare', 'Check that both devices show these emoji, in this order.');
      assert.equal(await card.getByRole('listitem').count(), 7);
      await tap("They don't match");
      await step('mismatch', "The emoji didn't match, so nothing was linked.");

      await page.goto(`${url}?asked`);
      await tap('Approve');
      await tap('They match');
      await step('confirmed', 'Now tap “They match” on your other device.');
      await page.close();
    }
  } finally {
    await browser?.close();
    if (server) await new Promise<void>(resolve => server!.httpServer!.close(() => resolve()));
    await rm(scratch, { recursive: true, force: true });
    await rm(profile, { recursive: true, force: true });
  }
});
