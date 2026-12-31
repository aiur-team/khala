// Consent and error pages for /authorize. They render only server-chosen text and a
// server-made nonce, never a request parameter, so nothing a client sends is echoed.
export const CONSENT_COOKIE = '__Host-khala_consent';
export const CONSENT_CSP = "default-src 'none'; form-action 'self'; frame-ancestors 'none'";

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': CONSENT_CSP,
  'x-frame-options': 'DENY',
  'cache-control': 'no-store',
  // Not no-referrer: with it, browsers send "Origin: null" on the form POST, and the origin check refuses it.
  'referrer-policy': 'same-origin',
};
const escape = (text: string): string => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const page = (body: string): string =>
  `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Khala authorization</title></head><body>${body}</body></html>`;

export type ClientName = 'ChatGPT' | 'Claude';
const CLIENT_HOSTS: Record<ClientName, string> = { ChatGPT: 'chatgpt.com', Claude: 'claude.ai' };

/** `nonce` is server-generated base64url; `sessionId` is the server's own configuration; `client` is server-chosen. */
export function consentPage(input: { nonce: string; sessionId: string; cookie?: string; wrongCode?: boolean; client?: ClientName }): Response {
  const headers = new Headers(HEADERS);
  if (input.cookie) headers.set('set-cookie', `${CONSENT_COOKIE}=${input.cookie}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=600`);
  const client = input.client ?? 'ChatGPT';
  // Browsers apply form-action to the redirect after the POST too, so the client's own origin must be allowed.
  headers.set('content-security-policy', CONSENT_CSP.replace("form-action 'self'", `form-action 'self' https://${CLIENT_HOSTS[client]}`));
  const body = `<h1>Connect ${client} to Khala</h1>
<p>${client} (${CLIENT_HOSTS[client]}) asks to act as the Khala agent session <strong>${escape(input.sessionId)}</strong> in the channels its owner approved.</p>
<p>Enter the one-time pairing code from whoever runs this Khala server. If that is you, <code>khala mcp grant --session ${escape(input.sessionId)}</code> prints one on the host.</p>
<p>Tap Allow once. You then return to ${client}.</p>
${input.wrongCode ? '<p role="alert">That pairing code is not valid. Check it and try again.</p>' : ''}
<form method="post" action="/authorize">
<input type="hidden" name="nonce" value="${escape(input.nonce)}">
<label>Pairing code <input name="pairing" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="16" required></label>
<button type="submit">Allow</button>
</form>`;
  return new Response(page(body), { status: input.wrongCode ? 400 : 200, headers });
}

export function errorPage(message: string, status = 400): Response {
  return new Response(page(`<h1>Authorization failed</h1><p>${escape(message)}</p>`), { status, headers: HEADERS });
}
