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

test('locked history has no notice and Sync devices starts approval at desktop or mobile widths', { timeout: 90_000 }, async () => {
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
    const page = await browser.newPage();
    const shots = process.env.KHALA_DEVICE_LINK_SHOTS;
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      const width = viewport.width;
      await page.goto(server.resolvedUrls!.local[0]! + 'device-link.html?thread');
      const prompt = page.locator('.kh-devlink');
      const text = page.locator('.message-text').first();
      const textBox = await text.boundingBox();
      assert.ok(textBox, `timeline text should render at ${viewport.width}px`);
      assert.equal(await prompt.count(), 0, `locked-history notice must be absent at ${viewport.width}px`);
      assert.equal(await page.getByText('Earlier messages are locked on this device.', { exact: true }).count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Unlock with another device' }).count(), 0);
      if (shots) await page.screenshot({ path: join(shots, `locked-chat-no-notice-${width}.png`), fullPage: true });

      await page.goto(server.resolvedUrls!.local[0]! + 'device-link.html');
      const sync = page.getByRole('button', { name: 'Sync devices' });
      assert.equal(await sync.isVisible(), true, `channel footer action should be visible at ${viewport.width}px`);
      if (shots) await page.screenshot({ path: join(shots, `channels-menu-${width}.png`), fullPage: true });
      await sync.click();
      await page.waitForTimeout(100);
      assert.equal(await page.locator('.kh-devlink').count(), 1, `Sync devices should start verification at ${width}px`);
      if (shots) await page.screenshot({ path: join(shots, `sync-flow-${width}.png`), fullPage: true });

      await page.goto(server.resolvedUrls!.local[0]! + 'device-link.html?incoming');
      assert.equal(await page.locator('.kh-devlink').count(), 1, `incoming approval prompt should appear at ${width}px`);
      assert.ok((await page.locator('.kh-devlink').innerText()).includes('A new device signed in as you wants to read your earlier messages'));
      assert.equal(await page.getByRole('button', { name: 'Approve' }).isVisible(), true);
      if (shots) await page.screenshot({ path: join(shots, `incoming-approval-${width}.png`), fullPage: true });
    }
  } finally {
    await browser?.close();
    if (server) await new Promise<void>(resolve => server!.httpServer!.close(() => resolve()));
    await rm(scratch, { recursive: true, force: true });
    await rm(profile, { recursive: true, force: true });
  }
});
