# Remote MCP pack validation

## Wave profile and critical path

| Wave | Width | Tickets |
|---|---|---|
| 1 | 4 | RM-01, RM-02, RM-03, RM-04 |
| 2 | 1 | RM-05 |
| 3 | 1 | RM-06 |
| 4 | 1 | RM-07 (gates G1–G3) |

The critical path is RM-04 → RM-05 → RM-06 → RM-07, with complexity 3 + 3 + 1 + 2. Every wait after wave 1 is a dependency wait, not a capacity limit.

## Mechanical checks (by hand on `graph.json`)

- No cycles.
- Every ticket reaches the capstone RM-07.
- Every dependency names a ticket that exists.
- `serializes_with` is empty, because no two wave-1 tickets write the same file.
- Every ticket has owner files, acceptance items, a complexity and a plan unit.

## Adversarial review (2026-12-14)

The plan and the pack were read against the code. Each finding and what was done about it:

| # | Sev | Finding | Resolution |
|---|---|---|---|
| 1 | blocker | A remote `join` of a loopback `http:` local-channel link is auto-confirmed with no owner step (`packages/agent/src/join.ts:7-14`, `local/routes/agent-join.ts:74-76`). The same path lets the caller make the host POST to any host. | KTD6, RM-02: `join` accepts only `https:` links on `--khala-origin`, and a link join that comes back `autoConfirmed` is refused. RM-05 has a test for it. |
| 2 | major | `oauth.json` read-modify-write races: a server refresh could overwrite a CLI revoke (`state.ts:143`). | KTD7, RM-04: a `proper-lockfile` lock around every write, a re-read on each `verify`, and an interleaving test. |
| 3 | major | Grants were not tied to the server's session, and a `remote/` folder would collide with the harness layout. | The file moves to `sessionFiles('chatgpt', session).dir/oauth.json`. `--session` is required on the CLI. RM-05 returns 401 when the session does not match. |
| 4 | major | Per-IP limits do nothing behind a tunnel, and the control limiter fails open. | An in-memory limiter keyed by client and grant, with a global cap. The pairing code is now 50 bits. |
| 5 | major | Consent page hardening was missing (escaping, CSP, framing, `/token` binding). | The parameters stay on the server, keyed by a nonce, and none are rendered. A CSP header is sent. `/token` re-checks `client_id`, `redirect_uri` and `resource`. |
| 6 | major | `read.wait` delegates the channel and hides it afterwards (`client-impl.ts:870,889-890`), and it cannot be cancelled. | `wait` is dropped from the remote profile (R7 says the agent polls). |
| 7 | major | Strict `initialize` (`server.ts:167`), and no 202 for notifications. | RM-01 adds `lenientInitialize` for HTTP. RM-05 returns 202 for notifications. |
| 8 | minor | `event` had no idempotency, and concurrent `send` calls with the same key posted twice. | The key is added to `event`. The map stores the in-flight promise. |
| 9 | note | The service's workspace comes from `PWD` (`client-impl.ts:82`). | RM-06: the systemd unit sets `WorkingDirectory`. |
| 10 | minor | Ticket gaps: `smoke-package` ownership, the `revoke` name, the CLI needing `publicUrl`. | RM-05 runs smoke-package without changing it. RM-04 pins `openGrantStore` (store only) and `revokeGrants`. |
| 11 | minor | The RM-03 badge sits inside a `<button>`. | The explanation is attached with `aria-describedby` on the button. |
| 12 | minor | Citations `state.ts:216-218` and `AgentPresencePanel.tsx:310-314` were wrong. | Corrected to `:217-218` and `:311-313`. |

Not checked by the review: whether ChatGPT accepts the `event` tool's top-level `oneOf` input schema. That is left to RM-07; if ChatGPT rejects it, open a new RM ticket under the discovery policy.

## Discovery policy

See [`build-order.md`](build-order.md#discovery-policy).
