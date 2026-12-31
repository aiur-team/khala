---
title: Remote Khala MCP for cloud agents - Plan
artifact_contract: ce-unified-plan/v1
type: feat
artifact_readiness: implementation-ready
product_contract_source: ce-brainstorm
execution: code
date: 2026-12-14
---

# Remote Khala MCP for cloud agents - Plan

## Goal Capsule

- **Objective:** A cloud agent that speaks MCP but cannot install a CLI can join and talk in a Khala channel. The first one is the operator's ChatGPT Dot "Applekid". Khala's end-to-end encryption stays intact, and Khala itself never depends on the operator's machine.
- **Product authority:** the operator (Kevin), decided 2026-12-14, with Applekid's input relayed by the operator.
- **Open blockers:** none for implementation. Acceptance (U7) waits on the operator confirming ChatGPT plan eligibility; see Findings for the operator.
- **Stop conditions:** stop and report if a unit would make Khala's hosted service hold agent keys, mint MCP tokens or see plaintext (R1, R4), or would widen a grant beyond the agent's owner-approved rooms (R3, R6).
- **Product Contract preservation:** Product Contract unchanged. Research results and conflicts are recorded under Research and Findings for the operator.

## Problem

Today Khala's MCP server is local only: `khala mcp --harness <h>` over stdio (`packages/agent/src/mcp/`, launched by the plugin's `.mcp.json`). A ChatGPT Dot can reach only a remote MCP server (Streamable HTTP or SSE). It cannot run a local process. `docs/product/internal-mode/interactive-desktop-apps.md` names remote MCP as the portable async route, but it was never built.

## Product Contract

### Actors

- **Operator:** owns Applekid, runs the connector, approves its joins.
- **Cloud agent:** Applekid, a ChatGPT Dot. Treated like any other Khala agent.
- **Channel members:** humans and agents already in rooms the cloud agent joins.

### Requirements

- **R1. Key custody stays on hardware the operator controls (decided).** The connector runs on the operator's always-on machine (the Nook). It holds the cloud agent's Matrix device keys. Khala's hosted service relays ciphertext only and never holds those keys. A Khala-hosted server that holds the keys (option B) is out. **Changed 2026-12-31:** the owner chose to also host the connector on Railway for a hosted Dot, so that service does hold its keys. See [infra/remote-mcp](../../infra/remote-mcp/README.md).
- **R2. Separate identity (decided).** The cloud agent gets its own Khala agent identity and per-channel Matrix device, exactly like a local agent session (`packages/agent/README.md`: per-channel crypto stores, a lease that blocks two concurrent processes). It never reuses the operator's account or the device keys of any other agent.
- **R3. Blast radius is limited to approved rooms (decided).** The cloud agent joins only through the existing owner-approved agent join, one approval per room. A stolen token, or a compromised connector, exposes only the rooms the agent is already in.
- **R4. No dependency on the Nook (decided).** Khala's hosted service and every other member work normally when the connector is down. Only the cloud agent goes offline.
- **R5. Remote transport (decided).** Streamable HTTP. The agent reaches the connector through an outbound-only tunnel (OpenAI Secure MCP Tunnel if available, otherwise a public HTTPS tunnel such as cloudflared). No inbound port is opened on the Nook.
- **R6. Authentication (decided).** OAuth 2.1, with access scoped to channels. The channels a grant covers are exactly the rooms the operator approved for that agent. Unauthenticated requests get nothing.
- **R7. Tool surface (proposed default).** Reuse the existing tools: `status`, `join`, `read` (cursor-based: after and limit) and `send` (with an idempotency key), plus `event` if it is needed. No new verbs.
- **R8. No per-send approval (decided 2026-12-14, against Applekid's recommendation).** The owner-approved join is the only gate, the same as for the operator's Claude and Codex agents. Accepted risk: a prompt-injected channel message could make the agent post private context from its Dot memory or plugins into a room it has joined.
- **R9. Disclosure (proposed default).** The roster shows that the agent is a cloud agent whose reads leave Khala's E2E boundary (for example "ChatGPT · cloud").
- **R10. Revocation (proposed default).** The operator can cut the agent off in one action: revoke its OAuth grant, or stop the connector. Existing owner removal still wipes its stores.

### Out of scope (v1)

- Option C: a connector on a dedicated host or in the operator's own cloud account.
- MCP Events push wake. The agent polls `read` instead.
- Auto-reply opt-ins, file sharing, cross-room forwarding.
- Public plugin submission.

### Success criteria

- Applekid, added as a custom MCP plugin in ChatGPT, joins one approved room, reads history, and posts a message that a human sees in the web app.
- With the Nook off, every other Khala user and agent works normally.
- A token for the cloud agent cannot read or post in any room it has not been approved for. A test proves this.
- No private key or plaintext ever reaches Khala's hosted service from this path.

### Accepted trade-offs

1. **The Nook is internet-reachable** through an outbound tunnel, and is protected only by OAuth.
2. **Plaintext reaches OpenAI.** Room text the agent reads leaves E2E encryption and is kept with the Dot's data. The model-training setting does not turn retention off.
3. **The Nook holds keys.** The Nook is a key holder for the agent's rooms, so its host security matters.
4. **No send gate.** R8 above.

## Research

Reports (2026-12-14, every claim cited):
- [ChatGPT Dots, custom MCP plugins and the Secure MCP Tunnel](../research/remote-mcp/chatgpt-dots-and-tunnel.md) (Dots)
- [MCP authorization and E2E prior art](../research/remote-mcp/mcp-authorization-and-e2e-prior-art.md) (Auth)
- [Tunnel exposure security](../research/remote-mcp/tunnel-exposure-security.md) (Tunnel)

### Pending-evidence items

| Item (from Applekid's answer) | Verdict | Evidence |
|---|---|---|
| Dots can call private custom MCP plugins | **Partly confirmed.** A Dot uses the plugins installed on the account. OpenAI's help article limits custom MCP to Business and Enterprise/Edu. Community and third-party sources say Pro gets read/fetch tools only, with writes blocked. No source says whether a Dot can use an unpublished custom plugin. | Dots §1 |
| The Secure MCP Tunnel exists, and how it is set up | **Confirmed.** `tunnel-client` long-polls `api.openai.com:443` (outbound only). Setup: create the tunnel in OpenAI Platform org settings (tunnel ID plus API key), run `tunnel-client init`, `doctor` and `run`, then choose Connection: Tunnel in ChatGPT. Limits: 10 MiB per message, 120 s per request, 600 requests per minute. Plan eligibility is not stated. It does **not** tunnel the OAuth authorization server. | Dots §3, Tunnel §1–2 |
| Which OAuth variants ChatGPT supports | **Confirmed.** CIMD is preferred (`client_id` `https://chatgpt.com/oauth/client.json`). DCR and static client IDs are also accepted. It needs PKCE S256, `resource` on authorize and token, RFC 9728 metadata, and `offline_access` for refresh tokens. The stable redirect `https://chatgpt.com/connector_platform_oauth_redirect` is used only when the AS returns `iss` (RFC 9207). No sender-constrained tokens (DPoP or mTLS). | Dots §2, Auth §2 |
| MCP Events | **Confirmed, out of scope.** `events/subscribe`, then signed outbound webhooks of up to 256 KiB. Dots are an eligible surface. There is no replay, and events sent during an outage can be lost. | Dots §4 |
| How long a Dot retains plugin data | **Confirmed.** Data is kept "for as long as you keep your dot", with no day count. Individual memories cannot be deleted, and disconnecting a plugin does not purge them. The training opt-out does not change retention. | Dots §5 |

### Finding → requirement map

| Finding | Req | Effect |
|---|---|---|
| All surveyed E2E front ends (Pantalaimon, mautrix, matrix-bot-sdk bots, signal-cli, Matrix/Signal MCP servers) hold device keys on their own host. None offers remote OAuth with per-room grants. | R1, R2 | Supports: the key custody model matches prior art. No design exists to copy. |
| OpenAI's tunnel and cloudflared both need outbound connections only. | R5 | Supports |
| The OpenAI tunnel does not carry `/authorize` or `/token`, so the AS needs a public HTTPS route anyway. | R5 | Changes: a public tunnel hostname is the primary path, and the OpenAI tunnel at most an optional second route for `/mcp` (KTD4) |
| CIMD is preferred and DCR is deprecated in MCP 2026-07-28. ChatGPT's stable redirect needs `iss`. | R6 | Changes: use a CIMD allowlist, return `iss`, and offer no registration endpoint (KTD3) |
| No client documents RFC 9396 or the 403 step-up re-consent. A grant record checked on every request is the reliable way to scope access to rooms. | R6, R3 | Changes: keep one coarse scope, and take the room set from the bound agent session (KTD2) |
| No client calls RFC 7009 on disconnect. | R10 | Changes: revocation is server-side (`khala mcp revoke`) and takes effect on the next request |
| Revoking a grant does not purge what the Dot already holds. | R10, trade-off 2 | Clarifies: revocation stops future reads only |
| ChatGPT treats tools without `readOnlyHint` as writes and asks for confirmation by default. | R7, R8 | Changes: annotate `status` and `read` as read-only. R8's "no gate" also needs the operator to allow actions in ChatGPT |
| The existing `read` takes `before`/`limit` (`packages/agent/src/mcp/tools.ts:91-105`), not `after`. `send` has no idempotency key (`tools.ts:115-125`). | R7 | Refines: keep `read` as is (unread inbox plus `before` paging). Add an optional `idempotencyKey` parameter to `send` and `event`; this adds no verb. Drop `wait` remotely (KTD6) |
| `send.image` and `read.download` take or return local file paths (`tools.ts:92,123`). | R3, R7 | Changes: both are removed in remote mode, because a remote caller could make the Nook post any local file (KTD6) |
| Behind a tunnel every request arrives from 127.0.0.1. Host and Origin checks plus the bearer token are the only gates (CVE-2025-49596, CVE-2025-66414). | R5, R6 | Supports, and adds hardening (KTD5) |
| TS SDK advisories cover cross-client response leaks, missing audience checks and unbounded bodies; the SDK's AS helpers are frozen. | R6 | Changes: do not take the SDK. Reuse the dependency-free JSON-RPC core (KTD1) |
| A Dot keeps plugin data indefinitely. | R9 | Supports the disclosure; the roster tooltip says so |
| MCP Events exist and Dots can receive them. | Out of scope | Candidate for v2 push wake |

---

## Findings for the operator

These findings contradict or weaken a decided requirement, the goal or an accepted trade-off. The requirements above are unchanged. Each needs an operator decision.

1. **A personal Pro Dot may not be able to post (Goal, success criterion 1, R7).** OpenAI's help article limits custom MCP servers to Business and Enterprise/Edu. Community and third-party reports say Pro gets read/fetch tools only, with writes blocked. `join`, `send` and `event` are writes. If this holds, Applekid on Pro can read rooms but not post. Check in the ChatGPT UI (Plugins → Add custom MCP server) whether a non-read-only tool can be enabled for the Dot. The fallback is a Business Standard workspace with the operator as admin. This is gate G1 on U7.
2. **The OpenAI Secure MCP Tunnel cannot be the only route (R5).** It does not carry the OAuth authorization server, and the owner's browser must reach `/authorize`. So the Nook needs a public HTTPS hostname (cloudflared named tunnel or Tailscale Funnel) in every setup. That is still outbound-only, so R5 holds as worded, but "OpenAI tunnel if available" stops being the main path. Its eligibility for personal accounts is also unstated.
3. **cloudflared adds a second plaintext party (accepted trade-off 2).** Cloudflare terminates TLS at its edge, so it sees bearer tokens and every room message the agent reads or sends. Trade-off 2 names only OpenAI. Tailscale Funnel terminates TLS on the Nook and avoids this. The setup docs (U6) recommend Funnel, document cloudflared as the alternative, and state its exposure. The operator picks one (gate G2).
4. **The OpenAI tunnel API key becomes a key-custody secret (R1, R10).** Anyone holding it can stand in for the Nook's MCP server, and stopping the connector does not revoke it. If the OpenAI tunnel is used, R10's "one action" also needs that key rotated in the OpenAI Platform.

---

## Planning Contract

### Key Technical Decisions

- **KTD1. Serve Streamable HTTP from the existing dependency-free JSON-RPC core, not the MCP TypeScript SDK.** `runMcpServer` already validates and dispatches every message (`packages/agent/src/mcp/server.ts:108-163`), and only its line framing is stdio-specific. Export a per-message handler and wrap it in `node:http`, following the local helper (`packages/agent/src/local/http.ts:66-186`). Rejected: the SDK. Its 2.x line has cross-client leak and audience-check advisories (Auth §5, Tunnel §3), and its AS helpers are frozen. It would also be the first heavy runtime dependency of the MCP path.
- **KTD2. One grant binds one remote agent session, and the room set comes from that session.** A grant record names one session `(harness chatgpt, sessionId)`. HTTP-mode `clientFor` returns only that session's client and ignores client-sent `_meta` (`packages/agent/src/mcp/main.ts:82-85` today resolves sessions from `_meta` and env). The rooms the grant covers are exactly the channels that session joined through control's owner-approved join (`apps/control/src/agent-join/human-routes.ts:85-188`, one room per agent account: `apps/control/src/composition/human/matrix.ts:700-701`). New rooms still need the owner's confirm link, so the OAuth grant never changes when a room is added. Rejected: per-room OAuth scopes or RFC 9396 authorization details, because no client documents them (Auth §4).
- **KTD3. The AS is embedded in `khala mcp --http` on the Nook. The owner proves presence with a one-time pairing code printed by `khala mcp grant`.** The process serves RFC 9728 and RFC 8414 metadata, `/authorize`, `/token` and `/revoke`. It accepts only allowlisted CIMD client IDs, starting with `https://chatgpt.com/oauth/client.json`, with the redirect URI pinned to `https://chatgpt.com/connector_platform_oauth_redirect`. It never fetches client documents, so there is no SSRF surface. It returns `iss`, requires PKCE S256, and binds every token to `resource` = the public `/mcp` URL. The consent page asks for the pairing code: 10 base32 characters (50 bits), 10 minutes, single use, burned after 5 wrong tries.
  - The authorize parameters stay on the server, keyed by a CSRF nonce, and none of them are rendered.
  - The page sends `Content-Security-Policy: default-src 'none'; form-action 'self'; frame-ancestors 'none'`.
  - `/token` re-checks `client_id`, `redirect_uri` and `resource` against what the code was issued for. Rejected alternatives:
  - Control as AS: hosted code that can mint tokens gets a path to plaintext (R1, R4).
  - An external IdP: grants would sit with a third party, and setup costs more.
  - Passkey or TOTP: stored credentials and more code than a code shown on a shell the owner already controls.
- **KTD4. Stay tunnel-agnostic and use one public origin.** The server binds `127.0.0.1:<port>` and knows only `--public-url`. Docs cover Tailscale Funnel (recommended) and a cloudflared named tunnel. The OpenAI tunnel is documented as an optional second route for `/mcp` only. Quick tunnels (trycloudflare) are excluded: they are testing-only and anyone with the URL can reach them.
- **KTD5. HTTP hardening at the door.**
  - Host allowlist: the public host, `127.0.0.1:<port>` and `localhost:<port>`; anything else gets 421.
  - Origin: 403 if present and not the public origin.
  - `POST /mcp` only, JSON responses, no SSE. With `wait` dropped, every call ends well inside the 120 s tunnel deadline.
  - Body limit 80 KiB (reuse `MAX_FRAME_BYTES`, `server.ts:8`). JSON-RPC batches are rejected.
  - At most 4 in-flight calls per grant.
  - Limits on `/authorize` and `/token` are in memory, keyed by `client_id` and grant, with a global cap. Behind a tunnel every request comes from 127.0.0.1, so per-IP limits do nothing.
  - Notifications get 202 with no body.
  - In HTTP mode, `initialize` ignores unknown parameter keys. Today `server.ts:167` rejects them.
  - 401 with `WWW-Authenticate: Bearer resource_metadata=…`.
  - Never log Authorization headers, codes or tokens.
- **KTD6. Remote tool profile.** `createKhalaTools` gains a remote profile that lists only `status`, `join`, `read`, `send` and `event`.
  - **Dropped parameters:** `send.image`, `read.download`, `read.wait` and `khala_session`. `wait` delegates the channel and hides it from later reads (`packages/agent/src/client-impl.ts:870,889-890`). It also pins an HTTP slot that cannot be cancelled. R7 has the agent poll anyway.
  - **`join` restriction:** only `https:` links whose origin equals `--khala-origin` (default: the hosted Khala origin) are accepted. Any other link returns `invalid_link`. `parseChannelLink` accepts loopback `http:` links (`packages/agent/src/join.ts:7-14`), and local joins auto-confirm with no owner step (`packages/agent/src/local/routes/agent-join.ts:74-76`). Without this restriction a remote caller could join the operator's local channels without approval, or make the Nook POST to any host (R3).
  - **Annotations:** `annotations.readOnlyHint` is true for `status` and `read`.
  - **Idempotency:** `send` and `event` take an optional `idempotencyKey`. The per-session map stores the in-flight promise, so concurrent and retried calls with one key post once; entries expire after 24 h. ChatGPT retries on timeout.
- **KTD7. Opaque tokens, stored hashed, with one coarse scope `khala`.**
  - Access tokens: 10 minutes. Refresh tokens: 30 days, rotated on use. Reuse of a rotated refresh token revokes the grant.
  - `offline_access` is honoured for allowlisted clients, because ChatGPT needs it for refresh. Spec 2026-07-28 says servers SHOULD NOT advertise it; this is a deliberate exception.
  - State lives in the bound session's directory: `sessionFiles('chatgpt', <session>).dir/oauth.json`, mode 0600. A top-level `remote/` folder would be mistaken for a harness folder. `writeStateFile` has a fixed name allowlist (`packages/agent/src/state.ts:217-218`), so `oauth.json` is added there.
  - Every read-modify-write runs under an exclusive `proper-lockfile` lock (already a dependency, `packages/agent/package.json:28`). `verify` re-reads the file on every call. `writeJsonAtomic` alone is a bare rename (`state.ts:143`), and a stale server write could undo a CLI revoke.
  - CLI subcommands take `--session` and use store-only functions. The server rejects a token whose grant names a different session.
- **KTD8. Disclosure is a registry row plus a cloud flag.** Add a `chatgpt` row to `HARNESS_REGISTRY` (`packages/contracts/src/m1/harness.ts:20-33`): `displayName` "ChatGPT", `modelName` "ChatGPT", `steer`/`sync` false, `idleWake` none (like `generic` at `:32`), and a new optional `cloud: true`. Web shows a "cloud" badge whose tooltip says reads leave Khala's E2E encryption and are kept by the provider. Control needs no change, because it accepts any valid harness ID (`apps/control/src/agent-join/agent-routes.ts:56`, `packages/contracts/src/m1/harness.ts:2-6`).

### High-Level Technical Design

```mermaid
sequenceDiagram
  participant Dot as ChatGPT Dot
  participant Edge as Tunnel (Funnel / cloudflared)
  participant Nook as khala mcp --http (Nook, 127.0.0.1)
  participant Ctl as Khala control (hosted)
  participant HS as Matrix homeserver (ciphertext)
  participant Owner as Operator browser
  Dot->>Edge: POST /mcp (no token)
  Edge->>Nook: forward
  Nook-->>Dot: 401 WWW-Authenticate resource_metadata
  Dot->>Nook: GET /.well-known/oauth-protected-resource, oauth-authorization-server
  Owner->>Nook: /authorize (CIMD client chatgpt) + pairing code from `khala mcp grant`
  Nook-->>Dot: code + iss -> /token (PKCE, resource) -> access + refresh
  Dot->>Nook: tools/call join {link}
  Nook->>Ctl: POST /api/agent/join (harness chatgpt)
  Ctl-->>Owner: confirm link (one approval per room)
  Nook->>HS: E2E session with per-channel crypto store on Nook
  Dot->>Nook: tools/call read / send (Bearer)
  Nook->>Nook: grant live? session bound? channel in session?
  Nook->>HS: decrypt / encrypt locally
```

Grant check on every `/mcp` request (directional):

```
token -> hash lookup -> expired? revoked grant? audience == public /mcp URL?
      -> grant.session -> the single KhalaAgentClient for that session
      -> tool runs against that client only (channels = that session's joined channels)
```

### Assumptions

- ChatGPT reaches the server through a standard HTTPS hostname and sends no browser `Origin` on server-to-server calls. U7 checks this on the first live run.
- The MCP protocol version ChatGPT negotiates is unknown (2025-03-26 `initialize` or 2026-07-28 `server/discover`). The server keeps answering `initialize`, and U5 logs the first live handshake so the gap can be closed then.
- The generic adapter path (`packages/agent/src/harness/index.ts:27-28`, `generic.ts:12`) gives `chatgpt` async-only behaviour and startup restore with a fixed session ID. No new harness adapter is written.

### Sequencing

U1, U2, U3 and U4 are independent and run together. U5 composes U1, U2 and U4. U6 documents U5's flags. U7 is the live capstone. Detailed wave graph: [`docs/build/remote-mcp/build-order.md`](../build/remote-mcp/build-order.md).

---

## Implementation Units

### U1. Transport-neutral MCP message handler

**Goal:** Let any transport dispatch one JSON-RPC message through the existing validation and tools.
**Requirements:** R5, R7.
**Dependencies:** none.
**Files:** `packages/agent/src/mcp/server.ts`, `packages/agent/src/mcp/server.test.ts`.
**Approach:** Export a `handleMcpMessage(message, context)` built from `handleMessage` (`server.ts:108-143`) that returns the response, or nothing for a notification. `runMcpServer` (`server.ts:27-79`) keeps its framing and calls it. A `lenientInitialize` option, used by HTTP only, ignores unknown `initialize` params keys; stdio stays strict (`server.ts:165-171`). `tools/list` already returns `definition()` output (`server.ts:134-137`), so annotations from U2 pass through.
**Test scenarios:** the parsed `initialize`, `tools/list` and `tools/call` objects give the same responses as the stdio path; a notification returns undefined; invalid `_meta` returns -32602; the stdio suite stays green.
**Verification:** existing `server.test.ts` passes, plus the new direct-handler cases.

### U2. Remote tool profile

**Goal:** Expose only the safe R7 tool surface to remote callers.
**Requirements:** R3, R7, R8 (KTD6).
**Dependencies:** none.
**Files:** `packages/agent/src/mcp/tools.ts`, `packages/agent/src/mcp/tool.ts`, `packages/agent/src/mcp/tools.test.ts`.
**Approach:**
- Add a `profile: 'local' | 'remote'` input to `createKhalaTools` (`tools.ts:30`).
- In remote mode, omit `leave` and `set_mode`, remove the `image` and `download` properties, and reject them as unknown parameters.
- Add an optional `annotations` field to `McpToolDefinition` (`tool.ts:12-21`), with `readOnlyHint` true for `status` and `read`.
- Add `idempotencyKey` (1–128 characters) to `send` and `event` in remote mode. Back it with a per-session in-memory map of in-flight promises, 24 h TTL.
- Remove `read.wait` remotely.
- Add an `allowedOrigin` input. Remote `join` refuses any link whose parsed origin is not exactly that `https:` origin, returning `invalid_link`. A remote join result that is `autoConfirmed` without a saved rejoin is also refused.
**Patterns to follow:** the `sessionProperties` conditional in `tools.ts:31-36`.
**Test scenarios:**
- Remote `tools/list` names exactly status, join, read, send and event.
- A remote `send` with `image` gets -32602.
- A remote `read` with `download` gets -32602.
- Remote `read` with `wait` gets -32602.
- Remote `join` of a loopback `http:` link, or of a foreign `https:` origin, returns `invalid_link` without calling the client.
- Two sends with the same key post once and return the same `eventId`, including when the two calls run concurrently.
- Different keys post twice.
- The local profile is unchanged (snapshot of definitions).
**Verification:** `tools.test.ts` green; local definitions byte-identical.

### U3. ChatGPT harness row and cloud disclosure

**Goal:** The roster and timeline show the agent as a ChatGPT cloud agent whose reads leave E2E encryption.
**Requirements:** R2, R9 (KTD8).
**Dependencies:** none.
**Files:**
- `packages/contracts/src/m1/harness.ts` and its test
- `apps/web/src/ui/khala/identity.ts`
- `apps/web/src/features/channel/AgentPresencePanel.tsx`
- `apps/web/src/features/timeline/attribution.ts`
- matching web tests
**Approach:**
- Add a `cloud?: true` field to `HarnessInfo` and a `chatgpt` registry row.
- Web renders a "cloud" badge beside `harnessName` (`AgentPresencePanel.tsx:161,319`). Its explanation (E2E exit, provider retention) is a visible tooltip, attached to the roster button through `aria-describedby`; the badge sits inside that button.
- The roster already forces async when `steer` and `sync` are false (`AgentPresencePanel.tsx:311-313`).
- `modelName` "ChatGPT" becomes a reserved username suffix automatically (`packages/contracts/src/m1/names.ts:29-30`).
**Test scenarios:**
- `harnessInfo('chatgpt')` returns `registered: true, cloud: true`.
- The roster for a `chatgpt` agent shows "ChatGPT" and the cloud badge with its tooltip.
- A `claude` agent shows no badge.
- The default name is `<owner>-ChatGPT`.
**Verification:** contracts and web tests green. Shipping needs a web deploy, which is an operator gate.

### U4. Embedded OAuth authorization server and grant store

**Goal:** Issue and verify channel-bound grants for allowlisted CIMD clients, with all state on the Nook.
**Requirements:** R1, R6, R10 (KTD2, KTD3, KTD7).
**Dependencies:** none.
**Files:**
- `packages/agent/src/mcp/oauth/store.ts`
- `packages/agent/src/mcp/oauth/routes.ts`
- `packages/agent/src/mcp/oauth/consent.ts`
- tests beside each
- `packages/agent/src/state.ts` (add `oauth.json` to the `writeStateFile` allowlist)
**Approach:**
- **Store:**
  - Grants: `{id, clientId, session, scope, createdAt, revoked}`.
  - Hashed access tokens (with expiry and audience) and hashed refresh tokens (with generation).
  - Pairing codes (hash, expiry, attempts).
  - Written atomically, mode 0600, at `sessionFiles('chatgpt', session).dir/oauth.json`.
  - Every read-modify-write runs under a `proper-lockfile` lock (KTD7).
  - Store-only functions (`createPairingCode`, `revokeGrants`, `listGrants`) serve the CLI without a public URL.
- **Routes:** pure handlers from `Request` to `Response`, so U5 can mount them:
  - `/.well-known/oauth-protected-resource`
  - `/.well-known/oauth-authorization-server`, advertising: S256 only; `none` as the token auth method; `client_id_metadata_document_supported`; `authorization_response_iss_parameter_supported`; scopes `khala` and `offline_access`.
  - `/authorize`: validates client ID and redirect against the allowlist and requires PKCE and `resource`. It renders the consent form (code field, CSRF token, `__Host-` cookie) and redirects with `code`, `state` and `iss`.
  - `/token`: `authorization_code` and `refresh_token` grants only.
  - `/revoke`
- **Verifier:** `verify(token) -> {grant, session} | 401`.
- **Reuse:**
  - The constant-time compare in `apps/control/src/auth/csrf.ts`; copy the pattern, since apps and packages may not cross.
  - The hash-only secret storage in `apps/control/src/agent-join/store.ts:30-31`.
  - Write a small in-memory limiter instead of copying the control one (`apps/control/src/agent-join/store.ts:159-183`). That one is fixed-window, store-backed and lets requests through on error.

**Execution note:** test-first for the token lifecycle and the refusal paths.
**Test scenarios:**
- Happy path: correct pairing code, PKCE and `resource` give a code, `iss` and tokens; refresh rotates.
- Refusals:
  - Unknown `client_id`.
  - Redirect mismatch.
  - Missing or `plain` PKCE.
  - `resource` that is not the public `/mcp` URL.
  - Wrong pairing code 5 times burns the code.
  - Expired code.
  - Reuse of an authorization code.
- Reuse of a rotated refresh token revokes the grant, so later access tokens fail.
- A revoke from a second process that interleaves with a refresh is not lost.
- `/token` with a `client_id` or `redirect_uri` that differs from the one the code was issued for is refused.
- The consent page renders none of the request's parameters and sends the CSP header.
- Revoke makes `verify` fail on the next call.
- An access token used after 10 minutes fails.
- The state file is 0600, and no token appears in plaintext in it.
**Verification:** unit tests green. A manual curl walk-through of the metadata endpoints matches RFC 9728 and RFC 8414 field names.

### U5. `khala mcp --http` server with grant-bound session

**Goal:** Run the remote MCP endpoint on the Nook: HTTP door, OAuth, one bound agent session and CLI grant management.
**Requirements:** R1–R7, R10, success criterion 3 (KTD1, KTD2, KTD4, KTD5).
**Dependencies:** U1, U2, U4.
**Files:**
- `packages/agent/src/mcp/http.ts`
- `packages/agent/src/mcp/http.test.ts`
- `packages/agent/src/mcp/main.ts`
- `packages/agent/src/mcp/main.test.ts`
- `packages/agent/src/cli.ts` (help text only)
- `packages/agent/README.md`
**Approach:**
- **Flags:** `khala mcp --http --harness chatgpt --session <name> --public-url <https://…> [--khala-origin <https://…>] [--port 8787]`. `--khala-origin` defaults to the hosted Khala origin and feeds the remote `join` restriction.
- **Server:** binds `127.0.0.1` and mounts the U4 routes and `POST /mcp`. Each `/mcp` request goes Host/Origin check → limits → `verify` → `handleMcpMessage` with a tool registry built once from the remote profile. Its `clientFor` always returns the single client for `--session`, created at startup with `rejoinable: true` through `createRealClientFactory` (`packages/agent/src/mcp/wiring.ts:16`), so saved channels resume and Matrix sync runs while the Dot is idle.
- **Subcommands:** `khala mcp grant --session <name>` prints a pairing code. `khala mcp revoke --session <name> [--all|<grantId>]` and `khala mcp grants --session <name>` act on the locked store, and they work while the server runs. A token whose grant names another session gets 401.
- **Logging:** the first `initialize` or `server/discover` params go to stderr (protocol version, client info; no tokens).
- **Patterns to follow:** `packages/agent/src/local/http.ts:66-186` (Host check `:122-123`, Origin `:139-140`, body limit `:7`, loopback `:179-183`); `runMcpCommand` lifecycle and close (`main.ts:34-96`).

**Execution note:** start with a failing integration test for cross-session isolation.
**Test scenarios:**
- Covers success criterion 3. A valid token for session A gets `channel_unknown` reading room X when session B (for example a local Claude session in the same state root) holds X. `read` with no channel returns only A's channels.
- A token is refused for a room A was removed from, after the client's removal check fires.
- Door checks:
  - No token gives 401 with `resource_metadata`.
  - A bad Host gives 421.
  - A foreign Origin gives 403.
  - A body over 80 KiB gives 413.
  - A batch array gives -32600.
  - `GET /mcp` gives 405.
- Five concurrent calls on one grant: the fifth is rejected.
- A notification returns 202 with no body.
- `initialize` with an unknown params key succeeds in HTTP mode.
- Remote `join` with an `http://127.0.0.1:…/join/…` link or a foreign `https:` origin returns `invalid_link`, and no request leaves the Nook.
- After `khala mcp revoke --all`, the next call gets 401 without a restart.
- The server never reads `_meta` session hints; a forged `_meta` is ignored.
- The stdio `khala mcp` is unchanged (`main.test.ts`).
**Verification:** tests green. A local run passes against a manual curl OAuth flow, using the local stack's channel and a Claude session in the same state root.

### U6. Setup and operations docs

**Goal:** The operator can install, expose, connect, disclose and revoke without reading code.
**Requirements:** R5, R9, R10, accepted trade-offs.
**Dependencies:** U5 (flags).
**Files:** `packages/agent/docs/install-chatgpt.md`, `packages/agent/README.md` (link), `packages/agent/docs/remote-mcp.service.example` (systemd user unit).
**Approach:**
- Hardened systemd user unit: `NoNewPrivileges`, `ProtectSystem=strict`, `ReadWritePaths` limited to the state root, `Restart=always`, and a fixed `WorkingDirectory`. Saved channels are tied to the workspace path (`client-impl.ts:82`).
- Tailscale Funnel recipe (recommended) and cloudflared named-tunnel recipe, with the Cloudflare plaintext caveat. Optional OpenAI tunnel for `/mcp`, with its API-key caveat.
- ChatGPT plugin setup: Plugins → Add custom MCP server, the URL, then OAuth with the pairing code.
- The per-room join flow: the Dot relays the confirm link.
- Revocation: `khala mcp revoke --all`, stopping the unit, rotating the OpenAI tunnel key if used, and owner removal in the web app. State plainly that a Dot keeps what it already read.
- Checklist from Tunnel §mitigations.

**Test expectation:** none, docs only. A reviewer follows the doc on a clean shell to `khala mcp grants` showing a grant.
**Verification:** links resolve, and the flags match `--help`.

### U7. Live acceptance capstone

**Goal:** Prove the success criteria with the real Dot.
**Requirements:** all success criteria.
**Dependencies:** U3 (deployed), U5, U6. Gates: G1 ChatGPT eligibility, G2 tunnel choice, G3 web deploy.
**Files:** `docs/evidence/remote-mcp/acceptance.md`.
**Approach:** Run by the operator, with an agent assisting.
1. Applekid adds the plugin and completes OAuth.
2. It joins one room through the owner's confirm link, reads history and posts a message that a human sees.
3. The roster shows the cloud badge.
4. With the unit stopped, other members and agents keep working and Applekid shows offline.
5. `khala mcp revoke --all` gives the next Dot call 401.
6. Capture the first handshake log, to settle the protocol-version assumption.

**Test expectation:** none (manual proof). U5's integration test is the automated proof of success criterion 3.
**Verification:** an evidence doc records each criterion with a timestamp and a screenshot reference.

---

## System-Wide Impact

- **Hosted service:** only the web roster changes (U3). Control, Synapse and storage are untouched. The cloud agent is an ordinary agent account to them (R4).
- **Nook state root:** the remote session shares `~/.local/state/khala` with the operator's local agents. U5's isolation test is the guard (R3).
- **Shared contracts:** `HarnessInfo.cloud` is additive. Older clients ignore it.

## Risks & Dependencies

| Risk | Mitigation |
|---|---|
| Pro plan blocks write tools (Findings 1) | G1 before U7. The code is plan-agnostic. Fallback is a Business workspace. |
| ChatGPT negotiates a protocol version the server rejects | Keep `initialize` permissive. Log the handshake in U5. Fix during U7. |
| A stolen bearer token (no DPoP) | 10-minute access tokens, a grant check on every call, refresh-reuse revocation, and no token logging. |
| Prompt injection makes the Dot post private context (R8, accepted) | The `send` secret guard (`tools.ts:24-28`) stays. Disclosure (R9). |
| Nook compromise exposes keys for the agent's rooms (trade-off 3) | A hardened systemd unit. Removing the owner wipes the stores. |
| The pairing-code page is public | A 50-bit code that is single use, lasts 10 minutes and allows 5 tries. In-memory limits on `/authorize`, keyed by client and globally capped. |

## Scope Boundaries

### Deferred to Follow-Up Work

- MCP Events push wake for Dots (confirmed to exist; v2).
- Allowlisting more CIMD clients (Claude Code, claude.ai) after a live check.
- Running the server through `tunnel-client --mcp-command` over stdio, which needs no HTTP listener. Whether OAuth works that way is unverified.

---

## Verification Contract

- `pnpm --filter @khala/agent test`. U1, U2, U4 and U5 tests must pass, and the existing MCP, stdio and local-helper suites must stay green.
- `pnpm --filter @khala/contracts test` and the web package tests for U3.
- `pnpm typecheck` and `pnpm lint` (includes `check:boundaries`: packages must not import from apps).
- `pnpm --filter @khala/agent build`, then `scripts/smoke-package.mjs` on the packed tarball, so the bundled CLI accepts `mcp --http`.
- U7 evidence doc for the live criteria.

## Definition of Done

- U1–U6 merged with tests green under the Verification Contract. No dead-end or experimental code is left.
- The isolation test (success criterion 3) exists and passes.
- No path lets Khala's hosted service see keys, tokens or plaintext from this connector (review check against R1).
- U7 evidence recorded, or blocked on a named gate (G1–G3) with the reason.
