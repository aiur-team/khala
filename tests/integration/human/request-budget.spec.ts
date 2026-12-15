import { expect, test, type Page, type Request } from '@playwright/test';
import { freshPage, readLiveHumanEnvironment, signIn, syntheticCanary } from './fixtures';

const environment = readLiveHumanEnvironment();
const IDLE_MS = Number(process.env.KHALA_BUDGET_IDLE_MS ?? 60_000);

type Tally = Map<string, { count: number; bytes: number }>;

/** Groups by API route or Matrix endpoint (ids stripped), so a budget names the call that grew. */
function key(url: URL): string {
  if (url.pathname.startsWith('/_matrix/')) return `matrix ${url.pathname.replace(/\/(![^/]+|%21[^/]+|@[^/]+|%40[^/]+|\$[^/]+|%24[^/]+)/gu, '/:id').replace(/\/[A-Za-z0-9_-]{20,}$/u, '/:id')}`;
  if (url.pathname.startsWith('/api/')) return `api ${url.pathname}`;
  return url.pathname.startsWith('/assets/') ? `asset ${url.pathname.split('.').pop()}` : `page ${url.pathname.split('/')[1] ?? ''}`;
}

function record(page: Page): { tally: Tally; stop: () => Promise<Tally> } {
  const tally: Tally = new Map();
  const pending: Promise<void>[] = [];
  const onDone = (request: Request) => {
    pending.push((async () => {
      const sizes = await request.sizes().catch(() => null);
      const entry = tally.get(key(new URL(request.url()))) ?? { count: 0, bytes: 0 };
      entry.count += 1;
      entry.bytes += sizes ? sizes.responseBodySize + sizes.responseHeadersSize : 0;
      tally.set(key(new URL(request.url())), entry);
    })());
  };
  page.on('requestfinished', onDone);
  return { tally, stop: async () => { page.off('requestfinished', onDone); await Promise.all(pending); return tally; } };
}

const count = (tally: Tally, prefix: string) => [...tally].filter(([name]) => name.startsWith(prefix)).reduce((sum, [, v]) => sum + v.count, 0);
const show = (tally: Tally) => Object.fromEntries([...tally].sort((a, b) => b[1].count - a[1].count).map(([k, v]) => [k, `${v.count}× ${v.bytes}B`]));

// Counts React commits through the devtools hook React already calls in every build.
function countCommits() {
  const target = window as unknown as { __khalaCommits: number; __REACT_DEVTOOLS_GLOBAL_HOOK__?: unknown };
  target.__khalaCommits = 0;
  target.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true, renderers: new Map(), inject: () => 1, onScheduleFiberRoot() {}, onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {}, checkDCE() {}, onCommitFiberRoot() { target.__khalaCommits += 1; },
  };
}
const commits = (page: Page) => page.evaluate(() => (window as unknown as { __khalaCommits: number }).__khalaCommits);

test('an open channel stays within its request and render budget', async ({ browser }) => {
  test.setTimeout(IDLE_MS + 120_000);
  const context = await browser.newContext();
  await context.addInitScript(countCommits);
  const page = await freshPage(context, environment);
  await signIn(page, environment, environment.users[0]);
  await page.getByRole('button', { name: 'New channel', exact: true }).click();
  await page.getByRole('textbox', { name: 'Channel name', exact: true }).fill(`Budget ${environment.environmentId}`);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/channels\//u);
  const message = syntheticCanary('budget');
  await page.getByLabel('Message', { exact: true }).fill(message);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const row = page.locator('.timeline__row[data-event-id^="$"]', { hasText: message });
  await expect(row).toBeVisible({ timeout: 30_000 });

  const open = record(page);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(row).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(5_000);
  const opened = await open.stop();
  const openCommits = await commits(page);

  const idle = record(page);
  const before = await commits(page);
  await page.waitForTimeout(IDLE_MS);
  const idled = await idle.stop();
  const idleCommits = await commits(page) - before;

  console.log(JSON.stringify({ idleMs: IDLE_MS, open: show(opened), openCommits, idle: show(idled), idleCommits }, null, 1));
  const perMinute = (n: number) => n * 60_000 / IDLE_MS;
  // Budgets: an idle open channel makes no control-function calls beyond a slow roster refresh, and does not re-render
  // on a timer. Matrix /sync long-polls are expected (about two a minute) and are not counted here.
  expect(perMinute(count(idled, 'api '))).toBeLessThanOrEqual(2);
  expect(perMinute(idleCommits)).toBeLessThanOrEqual(2);
  expect(count(opened, 'api /api/human/messaging/participants')).toBeLessThanOrEqual(3);
  // Application read, the re-check after taking the device lease, and the re-check before the device is ready.
  expect(opened.get('api /api/human/me')?.count ?? 0).toBeLessThanOrEqual(3);
  await context.close();
});
