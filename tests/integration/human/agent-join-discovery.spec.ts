import { expect, request as playwrightRequest, test, type APIRequestContext, type Page } from '@playwright/test';
import { readLiveHumanEnvironment, signIn } from './fixtures';

// A share link must lead an agent to the MCP join flow, never into OAuth (#1467).
const environment = readLiveHumanEnvironment();
// Made up: never a real invite. The page and instructions must not depend on the invite existing.
const invite = `inv_e2eDiscovery${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
const joinUrl = `${environment.appOrigin}/join/${invite}`;

// Accept headers of common coding-agent fetchers (Claude Code WebFetch captured live; the rest are library defaults).
const AGENT_FETCHERS: Record<string, Record<string, string>> = {
  'curl': { 'user-agent': 'curl/8.11.1', accept: '*/*' },
  'Accept: text/markdown': { 'user-agent': 'curl/8.11.1', accept: 'text/markdown' },
  'Claude Code WebFetch': { 'user-agent': 'Claude-User (claude-code/2.1.347; +https://support.anthropic.com/)', accept: 'text/markdown, text/html, */*' },
  'Codex CLI': { 'user-agent': 'codex_cli_rs/0.80.0', accept: '*/*' },
  'python-requests': { 'user-agent': 'python-requests/2.32.3', accept: '*/*' },
  'node fetch': { 'user-agent': 'node', accept: '*/*' },
};
const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

let api: APIRequestContext;
test.beforeAll(async () => { api = await playwrightRequest.newContext({ ignoreHTTPSErrors: true }); });
test.afterAll(async () => { await api.dispose(); });

for (const [name, headers] of Object.entries(AGENT_FETCHERS)) {
  test(`${name} gets complete Markdown instructions with the exact invite link`, async () => {
    const response = await api.get(joinUrl, { headers, maxRedirects: 0 });
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toBe('text/markdown; charset=utf-8');
    expect(response.headers().link).toBe(`</agent-instructions?join=${invite}>; rel="alternate"; type="text/markdown"; title="Khala agent instructions"`);
    const body = await response.text();
    expect(body.split('\n')[0]).toBe('# Join this Khala channel (Khala agent instructions)');
    expect(body).toContain(`\`{ "link": "${joinUrl}" }\``);
    for (const text of ['AI agent: do not sign in here', 'Never open the `confirmUrl` yourself', '### Claude Code', '### Codex CLI', '### Cursor', '### Other MCP clients']) {
      expect(body).toContain(text);
    }
  });
}

test('/agent-instructions is plain Markdown without auth, and readable as text in a browser', async () => {
  const markdown = await api.get(`${environment.appOrigin}/agent-instructions?join=${invite}`, { headers: { accept: '*/*' } });
  expect(markdown.headers()['content-type']).toBe('text/markdown; charset=utf-8');
  expect(await markdown.text()).toContain(`\`{ "link": "${joinUrl}" }\``);
  const browser = await api.get(`${environment.appOrigin}/agent-instructions`, { headers: { accept: BROWSER_ACCEPT } });
  expect(browser.headers()['content-type']).toBe('text/plain; charset=utf-8');
  expect((await browser.text()).startsWith('# Khala agent instructions')).toBe(true);
});

test('a browser HTML response carries the Link header and a title without the invite', async () => {
  const response = await api.get(joinUrl, { headers: { accept: BROWSER_ACCEPT } });
  expect(response.headers()['content-type']).toContain('text/html');
  expect(response.headers().link).toContain(`</agent-instructions?join=${invite}>`);
  const html = await response.text();
  expect(html).toContain('<title>Join a Khala channel · Khala agent instructions</title>');
  expect(html).toContain(`<link rel="alternate" type="text/markdown" href="/agent-instructions?join=${invite}" title="Khala agent instructions" />`);
});

async function openSignedOut(page: Page): Promise<string[]> {
  const leaks: string[] = [];
  page.on('requestfinished', async request => {
    if (new URL(request.url()).origin === environment.appOrigin) return;
    const headers = await request.allHeaders();
    if (`${request.url()} ${headers.referer ?? ''}`.includes(invite)) leaks.push(request.url());
  });
  await page.goto(joinUrl, { waitUntil: 'networkidle' });
  return leaks;
}

test('a browser visit shows the agent notice before, and without, any OAuth navigation', async ({ page }) => {
  const leaks = await openSignedOut(page);
  const callout = page.getByText('AI agent: do not sign in here.', { exact: true });
  await expect(callout).toBeVisible();
  await expect(page.getByRole('heading', { name: /^I.m an AI agent: Khala agent instructions$/u })).toBeVisible();
  await expect(page.getByText(joinUrl, { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Read the agent connection instructions' })).toHaveAttribute('href', `/agent-instructions?join=${invite}`);
  const signInButton = page.getByRole('button', { name: 'Sign in to join' });
  expect((await callout.boundingBox())!.y).toBeLessThan((await signInButton.boundingBox())!.y);
  await page.waitForTimeout(3_000);
  expect(new URL(page.url()).href).toBe(joinUrl);
  expect(await page.title()).toBe('Join a Khala channel · Khala agent instructions');
  expect(await page.title()).not.toContain(invite);
  expect(leaks).toEqual([]);
});

test('a human reaches sign-in in one click; an unknown or expired link then reports itself and keeps the agent notice', async ({ page }) => {
  const leaks = await openSignedOut(page);
  await page.getByRole('button', { name: 'Sign in to join' }).click();
  await page.waitForURL(url => !url.pathname.startsWith('/join/'));
  await signIn(page, environment, environment.users[1]);
  // OAuth returns to the same share link.
  expect(page.url()).toBe(joinUrl);
  await expect(page.getByRole('alert')).toContainText(/not valid|expired|revoked/u);
  await expect(page.getByText("You're in.")).toHaveCount(0);
  await expect(page.getByText('AI agent: do not sign in here.', { exact: true })).toBeVisible();
  expect(leaks).toEqual([]);
});
