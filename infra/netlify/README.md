# Netlify packaging (KHA-131)

Deploys `apps/web` as a static SPA and `apps/control` as Netlify Functions from
one workspace-root build. See the [canonical plan](../../docs/plans/2026-09-16-kha-131-netlify-deployment-plan.md)
for the full design and [`docs/product/repo-layout.md`](../../docs/product/repo-layout.md)
for ownership boundaries.

## Layout

- `netlify.toml` (repo root) — build command, publish directory, functions
  directory, redirects and headers.
- `infra/netlify/env.schema.json` — documents the public/server environment
  variable contract. Netlify does not read this file; it is a reference for
  operators and for `control-store-live-check.ts`.
- `infra/netlify/functions-generated/` — **generated, gitignored.** Produced
  by `pnpm --filter @khala/control build:functions`
  (`apps/control/src/runtime/discover.ts`). This is Netlify's functions
  **input** directory, not its internal build output. Never hand-edit files
  here; they are overwritten on every build.
- `infra/netlify/control-store-live-check.ts` — isolated live-Blobs
  conformance check for the control-store adapter. Never run against a
  production site; see its own `--environment` guard.

## Build

```sh
pnpm install --frozen-lockfile
pnpm --filter @khala/control build:functions   # emits infra/netlify/functions-generated/
pnpm --filter @khala/web build                 # emits apps/web/dist
```

Netlify runs exactly this sequence (see `[build.command]` in `netlify.toml`).
A missing or malformed function producer (`apps/control/src/composition/{human,agent}/handlers.ts`)
fails `build:functions` with a specific error rather than silently shipping a
broken function; an *absent* producer module (the file doesn't exist yet) is
not an error — its routes are simply omitted and return `503
feature_unavailable` at runtime, so this ticket can ship before KHA-132/133
land their producers.

## Deploy

**Production deploys are manual and budgeted.** The account uses Netlify's credit plan: each production deploy costs 15 credits. Deploy previews and branch deploys are free. When credits run out, the site is paused.

- Test hosted changes on the local stack or on a free draft deploy (`netlify deploy` without `--prod`).
- Deploy to production only after the full local end-to-end run passes.
- `scripts/netlify-credits.mjs` estimates the period's usage. The `Netlify usage` workflow runs it daily and opens an issue when usage is high.

Deploying means a `workflow_dispatch` of `.github/workflows/deploy-prod.yml` with `confirm=DEPLOY`. A deploy cap is enforced per billing period, and the workflow
which builds exactly as above with
`PUBLIC_APP_ORIGIN=https://khala.aiur.team PUBLIC_HOMESERVER_ORIGIN=https://matrix.khala.aiur.team`,
then runs a pinned `netlify-cli` `deploy --prod --no-build --dir apps/web/dist
--functions infra/netlify/functions-generated --message "main <sha8>"`. The job
fails unless edge functions were bundled, the site's published deploy id equals
the new deploy, `POST /api/agent/join {}` returns 400 and `curl /join/inv_EXAMPLE`
returns agent markdown. Runs share the `deploy-prod` concurrency group and are
never cancelled, so deploys land in push order. The job does not wait for the
test suite; only the build must succeed. It authenticates with the
`NETLIFY_AUTH_TOKEN` repository secret. Rotate it with
`gh secret set NETLIFY_AUTH_TOKEN --repo aiur-team/khala`.

Manual fallback, for example when Actions is down: build with the same
commands and `PUBLIC_*` values, then run

```sh
cd / && NETLIFY_SITE_ID=e95155c4-1070-46f8-95eb-4ca86df16030 \
  netlify deploy --cwd "$CHECKOUT" --prod --no-build \
  --dir "$CHECKOUT/apps/web/dist" --functions "$CHECKOUT/infra/netlify/functions-generated" \
  --message "main <sha8>; <note>"
```

and check the same four things. Run it from outside the checkout with `--cwd`
for two reasons. At a monorepo root, `netlify-cli` otherwise asks which package
to deploy, and under `CI` it fails. In a git worktree nested inside another
repository, it otherwise resolves `edge_functions` against the parent repo and
silently ships no edge functions. Look for "Finished bundling edge functions" in
its output.

## Environment variables

Two disjoint groups, enforced by `infra/netlify/env.schema.json`:

- **Public** (`PUBLIC_*`) — inlined into the browser bundle. Safe to appear in
  client-side JavaScript. Set per Netlify deploy context.
- **Server** — read only inside a function's request handling (never at
  module import time), never logged, never echoed in a response body.

Production's `PUBLIC_APP_ORIGIN` is `https://khala.aiur.team` in both
`netlify.toml` for the build and the Netlify site's Functions-scoped production
environment for the control runtime. Netlify does not expose `netlify.toml`
environment variables to Functions. The OAuth callback is
`https://khala.aiur.team/api/human/auth/callback`.
Set `PUBLIC_HOMESERVER_ORIGIN` to the operator-provisioned Railway Synapse HTTPS
origin (a bare origin such as `https://matrix.example.com`, no path); it is
configuration, not an endpoint inferred or embedded by the app, and it is the
only non-self origin the CSP's `connect-src` admits.
Preview and branch deploys get their own Netlify-assigned origin and must use
separate OAuth client credentials and a separate `CONTROL_STATE_NAMESPACE` —
Netlify Blobs stores are shared across deploy contexts on a site, so
namespacing by `CONTROL_STATE_NAMESPACE` (not just by convention) is what
actually keeps preview writes out of production state. Untrusted preview code
must run on a separate Netlify site with its own credentials, not just a
separate namespace on the production site.

The human control runtime additionally requires `OIDC_ISSUER`, `OIDC_CLIENT_ID`,
`OIDC_CLIENT_SECRET`, `MATRIX_SERVER_NAME`,
`MATRIX_REGISTRATION_SHARED_SECRET`, `MATRIX_PASSWORD_DERIVATION_SECRET` and
`INVITATION_HMAC_SECRET`. All are context-scoped server variables except the
public homeserver origin. Under P17, the control runtime derives a stable
per-owner password, registers through Synapse's nonce/HMAC shared-secret
endpoint, exchanges the password server-side for a device access token, and
returns only that token. Keep the two Matrix secrets independent and at least
32 characters; neither secret nor the derived password may enter browser code.
`KHALA_DEBUG_HOST_PASSWORD` is optional and enables the Debug switch
(`docs/operations/debug-agent.md`).

For an isolated Matrix ingress, set the separate server-only
`MATRIX_REGISTRATION_INGRESS_TOKEN` on the Netlify site and the matching
`KHALA_REGISTRATION_INGRESS_TOKEN` at ingress. Only the registration nonce and
HMAC requests carry it; the ingress strips it before forwarding to Synapse.
The production `https://khala.aiur.team` origin opts into explicit browser
consent for agent admission. Other origins require
`KHALA_ADMISSION_MODE=explicit_browser_consent`; an explicitly invalid value
still fails closed. This code-level production opt-in is necessary because the
current Netlify CLI identity can read this site's environment but the API
rejects environment writes with `Forbidden`.

In the explicit mode, `GET /api/human/channel-access/inbox` uses the signed-in
owner session and the durable control-state namespace. A signed-out request
returns 401 and an owner with no requests receives an empty 200 response.
For stored requests, Control rechecks the personal link sponsor's live Matrix
membership and the durable room authority before showing the row. A joined
human may sponsor their own agent in a room created by someone else; the room
creator does not receive that human's agent request. Unavailable authority
returns 503.
The proof-key candidate and owner approval routes let the exact channel owner
approve a signed connector key for later discovery consent across that owner's
channels. The link resolves the owner; it does not limit the approval to one
channel. A Codex thread ID or Claude
session ID is displayed only as a caller-supplied label. The owner can revoke
an approval; discovery credentials are tied to that approval's revision.
The generated production entry composes signed discovery credential
authentication, durable request/status, owner decision/mute and live personal
link resolution. A proof-key candidate must first be approved by its signed-in
human sponsor, then obtain a short-lived discovery credential with fresh DPoP
proof on each request. The journal keeps an exact, revision-bound approval
context for later owner decisions and status rechecks. A share link alone
cannot authenticate an agent. Hosted exchange, readiness and resume now use
fresh DPoP proof bound to the request body and the approved owner/key/session.
Exchange admits the exact Matrix participant and seals a one-use `cagrant_`;
`/api/agent/bootstrap/redeem` binds its device to the durable bootstrap store.
The issued adapter capability is scoped to that binding and proof key. Native
CLI activation and live model read/send still require their own acceptance
proof; owner approval alone never grants either action.

## Routing

The site root `/` alone is force-rewritten to the public splash page,
`apps/web/dist/landing/index.html`, built by the last step of
`pnpm --filter @khala/web build` (`apps/web/vite.landing.config.mjs`, source in
`apps/web/src/landing/`). It owns its own output directory and never writes
`dist/index.html` or `dist/assets`, so it cannot collide with the app entry.
The rule sits after `/api/*` and before the SPA fallback, and it needs
`force = true` because Netlify otherwise serves an existing `dist/index.html`
at `/` without consulting the rule.

`/api/*` rewrites to the generated control function before the SPA fallback is
considered, so a reload on a deep link (for example, a shared channel) serves
`index.html` while an API error stays a structured JSON response — never HTML.
Direct invocation of the Netlify function URL
(`/.netlify/functions/khala-control/...`) is normalized back to the same
`/api/...` path inside the handler, so it cannot bypass route, method, or auth
validation.

### Agent markdown (edge function)

`infra/netlify/edge-functions/agent-markdown/` (declared in `netlify.toml` via
`build.edge_functions` and `[[edge_functions]]`) runs on `/`, `/join/*` and
`/agent-instructions` only. When the request's `Accept` names no `text/html`,
names `text/markdown` at least as high (Claude Code's WebFetch sends
`text/markdown, text/html, */*`), or ranks `text/plain` above it (bare `curl`
sends `*/*`), it answers 200 `text/markdown; charset=utf-8` with `/AGENTS.md`;
for `/join/<token>` and `/agent-instructions?join=<token>` it prepends the
join steps naming the exact link. `/agent-instructions` always answers the
Markdown (as `text/plain` to browsers). Browsers on `/join/*` get the app
shell with a `Khala agent instructions` title and an alternate link carrying
the invite, and the app shows the agent notice and a "Sign in to join" button
instead of redirecting to OAuth. Every `/join/*` response carries a `Link`
header to its Markdown instructions and `Vary: Accept`.
The function never logs the URL (it carries the invitation token). The pure
negotiation logic is unit-tested in `infra/netlify/agent-markdown.test.ts`.
`netlify deploy --no-build` bundles the directory itself; check its output for
"Finished bundling edge functions".

`netlify.toml` deliberately sets no `build.base`: an explicit `base = "."`
resolves against the nearest `.git` *directory*, which for a git worktree is
the parent repository, so edge functions would be read from the wrong checkout.

## What the deployment boundary does not do

- It does not implement `apps/control/src/composition/agent/handlers.ts`
  (KHA-133 owns that producer).
- It does not declare the Content-Security-Policy in `netlify.toml`, which
  cannot interpolate an environment variable. `pnpm --filter @khala/web build`
  writes `apps/web/dist/_headers` with `connect-src 'self' <PUBLIC_HOMESERVER_ORIGIN>`
  (`apps/web/src/composition/human/hosted-config.ts`). A malformed origin fails
  the build; a missing one keeps `connect-src 'self'`, and the app then shows an
  explicit "Khala is unavailable" screen instead of a blank page.
- It does not run `control-store-live-check.ts` against real credentials —
  that requires a provisioned preview Netlify site and Blobs store, which is
  an external deployment gate.
