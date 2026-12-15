# Remote MCP build order

- Plan: [`docs/plans/2026-12-14-001-feat-remote-mcp-plan.md`](../../plans/2026-12-14-001-feat-remote-mcp-plan.md). Each ticket quotes its plan unit (U-ID) and KTDs. The plan is authoritative.
- Research: [`docs/research/remote-mcp/`](../../research/remote-mcp/).
- Graph: [`graph.json`](graph.json). Tickets: [`tickets/`](tickets/).
- Status: **not filed.** Tracker numbers are `null` until the operator reviews the pack and the per-ticket deep dives.

## Tickets

| ID | Unit | Title | Lane | C | Depends on | Gates |
|---|---|---|---|---|---|---|
| [RM-01](tickets/RM-01.md) | U1 | Transport-neutral MCP message handler ([#1483](https://github.com/aiur-team/khala/issues/1483)) | agent | 1 | — | — |
| [RM-02](tickets/RM-02.md) | U2 | Remote tool profile ([#1479](https://github.com/aiur-team/khala/issues/1479)) | agent | 2 | — | — |
| [RM-03](tickets/RM-03.md) | U3 | ChatGPT harness row and cloud disclosure ([#1482](https://github.com/aiur-team/khala/issues/1482)) | web | 2 | — | — |
| [RM-04](tickets/RM-04.md) | U4 | Embedded OAuth AS and grant store ([#1480](https://github.com/aiur-team/khala/issues/1480)) | auth | 3 | — | — |
| [RM-05](tickets/RM-05.md) | U5 | `khala mcp --http` with grant-bound session ([#1490](https://github.com/aiur-team/khala/issues/1490)) | agent | 3 | RM-01, RM-02, RM-04 | — |
| [RM-06](tickets/RM-06.md) | U6 | Setup and operations docs ([#1495](https://github.com/aiur-team/khala/issues/1495)) | ops | 1 | RM-05 | — |
| [RM-07](tickets/RM-07.md) | U7 | Live acceptance capstone | acceptance | 2 | RM-03, RM-05, RM-06 | G1, G2, G3 |

## Waves

| Wave | Tickets | Ready because |
|---|---|---|
| 1 | RM-01, RM-02, RM-03, RM-04 | No dependencies. Write surfaces are disjoint: `server.ts`; `tools.ts`/`tool.ts`; contracts and web; the new `mcp/oauth/` directory plus a one-line `state.ts` allowlist. |
| 2 | RM-05 | Composes RM-01, RM-02 and RM-04. |
| 3 | RM-06 | Documents RM-05's final flags. |
| 4 | RM-07 | Capstone. Also waits on gates G1–G3. |

**Critical path:** RM-04 (C3) → RM-05 (C3) → RM-06 (C1) → RM-07 (C2). RM-04 is the longest wave-1 ticket, so start it first.

**Capacity:** wave 1 needs 4 agents; every later wave needs 1. Waits after wave 1 come from dependencies, not capacity. RM-03 can ship to the web early, since the roster label is harmless before RM-05 exists.

## Gates (operator)

- **G1:** in the ChatGPT UI, confirm that the Dot's plan can add a custom MCP server and enable a non-read-only tool (Findings for the operator 1). If not, use a Business workspace, or accept read-only v1.
- **G2:** choose Tailscale Funnel (recommended, TLS ends on the Nook) or a cloudflared named tunnel (Cloudflare sees plaintext) (Findings 3).
- **G3:** a web deploy that includes RM-03, within the Netlify credit budget.

## Mechanical checks

- No cycles. Each `depends_on` edge points to a lower wave.
- No orphans. RM-01, RM-02 and RM-04 reach RM-07 through RM-05; RM-03 reaches it directly; RM-06 reaches it directly.
- No dependency on a missing ticket.
- Every ticket has owner files, acceptance items, complexity, and a plan unit.
- `serializes_with` is empty: no two tickets in the same wave edit the same file. RM-04 touches `packages/agent/src/state.ts` only at the `writeStateFile` allowlist (`state.ts:217-218`), and no other ticket edits that file.

## Discovery policy

- An acceptance blocker found in RM-07 becomes a new RM ticket against the owning unit and keeps RM-07 open.
- Review findings go back to the owning ticket's PR. No follow-up ticket is opened for them.
- Nice-to-haves go to the plan's `Deferred to Follow-Up Work`: MCP Events, more CIMD clients, and stdio via `tunnel-client`. Do not open tickets for them in this build.
- A finding that contradicts a decided requirement (R1–R8) goes to the plan's "Findings for the operator". It is not fixed in code.

## Review findings

An adversarial read of the plan and this pack ran before commit. Results are recorded in [`validation.md`](validation.md).
