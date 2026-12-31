import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { freshPage, readLiveHumanEnvironment, signIn } from './fixtures';

const environment = readLiveHumanEnvironment();

/** `/new` sends a signed-out visitor to the login page, so the app shell needs a signed-in browser. */
async function signedIn(context: BrowserContext): Promise<Page> {
  const page = await freshPage(context, environment);
  await signIn(page, environment, environment.users[0]);
  return page;
}

test('production bundle boots standalone and keeps reserved APIs out of the SPA', async ({ context, request }) => {
  const page = await signedIn(context);
  await page.goto(`${environment.appOrigin}/new`);
  await expect(page.locator('.khala-app #kh-card')).toBeVisible();
  await expect(page.getByRole('navigation')).toHaveCount(0);
  await expect(page.getByRole('alert').filter({ hasText: /fixture|demo|sample/iu })).toHaveCount(0);

  const response = await request.get(`${environment.appOrigin}/api/human/unknown`);
  expect(response.status()).toBe(404);
  expect(response.headers()['content-type']).toContain('application/json');
  expect(await response.json()).toMatchObject({ code: 'not_found' });
});

test('host-content mount does not add a second navigation landmark', async ({ context }) => {
  const page = await signedIn(context);
  await page.goto(`${environment.appOrigin}/new?mount=hosted-content`);
  await expect(page.getByRole('navigation')).toHaveCount(0);
  await expect(page.locator('.khala-app #kh-card .kh-main')).toHaveCount(1);
  expect(new URL(page.url()).search).toBe('');
});

test('site root stays the public landing page, not the application shell', async ({ page }) => {
  await page.goto(environment.appOrigin, { waitUntil: 'networkidle' });
  await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(0);
});
