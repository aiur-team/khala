// Usage: node human-flow.mjs <origin> <join-path> <out-dir>
// Screenshots the human path (join page → one click → OAuth provider) and the
// /agent-instructions page as a browser shows it. Local stack only (self-signed TLS).
import { chromium } from '@playwright/test';

const [origin, joinPath, out] = process.argv.slice(2);
const browser = await chromium.launch();
for (const [label, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
  const context = await browser.newContext({ viewport, ignoreHTTPSErrors: true, ...(label === 'mobile' ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
  const page = await context.newPage();
  await page.goto(`${origin}${joinPath}`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Sign in to join' }).click();
  await page.waitForURL(url => !url.pathname.startsWith('/join/'));
  await page.waitForLoadState('networkidle');
  console.log(`${label}: one click → ${new URL(page.url()).origin}${new URL(page.url()).pathname}`);
  await page.screenshot({ path: `${out}/human-after-sign-in-click-${label}.png` });
  await page.goto(`${origin}/agent-instructions${joinPath.replace('/join/', '?join=')}`);
  await page.screenshot({ path: `${out}/agent-instructions-browser-${label}.png` });
  await context.close();
}
await browser.close();
