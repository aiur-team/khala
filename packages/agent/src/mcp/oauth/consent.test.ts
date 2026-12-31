import { expect, it } from 'vitest';
import { CONSENT_CSP, consentPage, errorPage } from './consent';

it('sends the CSP and anti-framing headers on every page', () => {
  // form-action also covers the redirect after the POST: without the client's origin, browsers block the way back.
  const consent = (origin: string) => CONSENT_CSP.replace("form-action 'self'", `form-action 'self' ${origin}`);
  for (const [response, csp] of [
    [consentPage({ nonce: 'n1', sessionId: 's1', cookie: 'c1' }), consent('https://chatgpt.com')],
    [consentPage({ nonce: 'n1', sessionId: 's1', client: 'Claude' }), consent('https://claude.ai')],
    [errorPage('no'), CONSENT_CSP],
  ] as const) {
    expect(response.headers.get('content-security-policy')).toBe(csp);
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('cache-control')).toBe('no-store');
    // no-referrer would make browsers send "Origin: null" on the consent POST, which the server refuses.
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
  }
});

it('escapes what it renders and only sets the cookie when given one', async () => {
  const response = consentPage({ nonce: 'n1', sessionId: 'a"<b>' });
  expect(response.headers.get('set-cookie')).toBeNull();
  const html = await response.text();
  expect(html).not.toContain('<b>');
  expect(html).toContain('name="nonce" value="n1"');
  expect(consentPage({ nonce: 'n1', sessionId: 's1', wrongCode: true }).status).toBe(400);
});
