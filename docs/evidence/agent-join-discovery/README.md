# Agent join discovery (#1467)

Evidence for making a Khala share link (`/join/<invite>`) lead AI agents to the MCP join flow instead of Google sign-in. Every invite id here is made up (`inv_EXAMPLE…`).

## Why agents landed on Google OAuth (before)

Two code paths sent agents there:

1. **Browser visits auto-redirected.** `/join/*` serves the SPA. A signed-out visitor hits `HumanScreen`'s `renderSignedOut`, which `apps/web/src/composition/human/mount.tsx` bound to `SignInRedirect`. On mount, that component called `identity.beginSignIn(path)` and `location.assign(...)` with no user action, for every signed-out route, `/join/*` included. `/api/human/auth/login` then answered 302 to `accounts.google.com`. A browser-driving agent (Playwright, Cursor's browser, computer use) reached the Google sign-in page in under a second, before any agent text was visible. See `production-before-browser.txt` and `production-before-oauth-*.png`.
2. **Claude Code's WebFetch got HTML.** The `agent-markdown` edge function served Markdown only when `text/markdown`/`text/plain` ranked strictly above `text/html`. WebFetch sends `Accept: text/markdown, text/html, */*` (captured against httpbin.org/headers), which is a tie, so it received the app shell. The shell's only agent text was a visually hidden block without the exact link, plus `<title>Khala</title>`. The Markdown path worked only for curl-style `*/*` clients. See the WebFetch entry in `production-before-transcripts.md`.

## What changed (after, local stack)

- A signed-out `/join/*` visit no longer redirects. It renders the join page: an "**AI agent: do not sign in here.** Read the agent connection instructions" callout first, then "I'm a human: sign in to accept this invitation" with one **Sign in to join** button, then "I'm an AI agent: Khala agent instructions" (7 steps with the exact link). Other signed-out routes still redirect as before. `join-page-*.png`, `local-after-browser.txt` (no navigation away; title `Join a Khala channel · Khala agent instructions`).
- One click on **Sign in to join** reaches the OAuth provider (Dex locally, Google in production). `human-after-sign-in-click-*.png`.
- Markdown is served when `text/markdown` ranks at least as high as `text/html`, so WebFetch gets it. Browsers never send `text/markdown`, so they still get the app. `local-after-transcripts.md` covers curl, `Accept: text/markdown`, Firefox, Claude Code WebFetch, Codex, Cursor (browser-like), python-requests and node fetch.
- `/agent-instructions` (optionally `?join=<invite>`) always returns the instructions. Agents get `text/markdown`; browsers get `text/plain`, so the text shows in the tab (`agent-instructions-browser-*.png`).
- Every `/join/*` response, HTML included, has `Link: </agent-instructions?join=<invite>>; rel="alternate"; type="text/markdown"; title="Khala agent instructions"`. The HTML title and `<link rel="alternate">` are rewritten the same way. The title never contains the invite.
- The Markdown for a join link opens with the 8-step procedure: harness, install for *this* harness (another harness's integration will not expose tools), restart/resume, `join` with the exact link, send the `confirmUrl` and never open it, poll `join`/`status`, then read history and listen. The full AGENTS.md follows, with copyable Claude Code, Codex, Cursor and generic MCP setup.

## Secrets and approval

- Invite in third-party requests: no. Google Fonts requests carry no referrer (`Referrer-Policy: same-origin`), and the OAuth 302 sets `Referrer-Policy: no-referrer`, so Google receives no `Referer` (checked with Playwright's actual sent headers). The edge function never logs URLs. The app has no analytics. The invite is never in `<title>`.
- No channel data before confirmation: the signed-out join page renders only static copy. Channel name, membership and history load only after sign-in and admission (`JoinRoute`, unchanged).
- An agent cannot approve its own join. `POST /api/human/agent-join/confirm` requires the human session cookie plus a CSRF header (`requireHumanMutation`; 401 `signed_out`, 403 `csrf_mismatch`/`forbidden_origin`, covered in `apps/control/src/agent-join/human-routes.test.ts`). The agent holds only its `pollSecret`, never a human session. The instructions tell it never to open the `confirmUrl`.

## Reproduce

From the repository root, against production or the local stack (`--insecure` for its self-signed certificate):

```sh
node docs/evidence/agent-join-discovery/transcripts.mjs https://khala.aiur.team/join/inv_EXAMPLEexpired000
node docs/evidence/agent-join-discovery/browser-nav.mjs https://127.0.0.1:8443/join/inv_EXAMPLEexpired000 /tmp/shot --insecure
node docs/evidence/agent-join-discovery/human-flow.mjs https://127.0.0.1:8443 /join/inv_EXAMPLEexpired000 /tmp
```
