// Usage: node browser-nav.mjs <join-url> <screenshot-prefix> [--insecure]
// Opens the link in headless Chromium like a browser-driving agent would and
// records every top-level navigation for 8 s, then screenshots desktop + mobile.
import { chromium } from '@playwright/test';

const [url, prefix] = process.argv.slice(2);
const insecure = process.argv.includes('--insecure');
const browser = await chromium.launch();
for (const [label, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
  const context = await browser.newContext({ viewport, ignoreHTTPSErrors: insecure, ...(label === 'mobile' ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
  const page = await context.newPage();
  const navigations = [];
  const thirdParty = new Set();
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations.push(frame.url().replace(/(code_challenge|state|nonce)=[^&]+/g, '$1=…')); });
  page.on('requestfinished', async request => {
    const origin = new URL(request.url()).origin;
    if (origin !== new URL(url).origin) thirdParty.add(`${origin} referer=${(await request.allHeaders()).referer ?? '(none)'}`);
  });
  await page.goto(url).catch(error => navigations.push(`error: ${error.message.split('\n')[0]}`));
  await page.waitForTimeout(8000);
  console.log(`## ${label}\nnavigations:\n${navigations.map(n => `  ${n}`).join('\n')}\ntitle: ${await page.title()}\nthird-party requests:\n${[...thirdParty].map(n => `  ${n}`).join('\n') || '  (none)'}\n`);
  if (prefix) await page.screenshot({ path: `${prefix}-${label}.png`, fullPage: true });
  await context.close();
}
await browser.close();
