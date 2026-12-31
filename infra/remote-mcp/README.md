# Hosted remote MCP (Railway)

Runs the published `khala-cli` as a remote MCP server at `https://mcp.khala.aiur.team/mcp`, so a
ChatGPT Dot can join channels without a machine of the owner's. It is the Railway service
`khala-mcp` in the `khala` project, with a volume at `/data`.

**This service holds the Dot's channel keys.** Whoever controls the Railway project can read the
channels where that Dot is approved. This reverses R1 of the
[remote MCP plan](../../docs/plans/2026-12-14-001-feat-remote-mcp-plan.md) for hosted Dots
(owner's decision, 2026-12-31). To keep the keys on your own machine instead, follow
[install-chatgpt.md](../../packages/agent/docs/install-chatgpt.md).

It serves **one owner and one Dot** (`--session dot`). Do not give the address and a pairing code to
someone else: they would act as the same agent, in the same channels.

- **Deploy:** `railway up infra/remote-mcp --path-as-root --service khala-mcp --ci`. To upgrade, change the
  `khala-cli` version in the `Dockerfile` first. Volumes don't overlap, so a deploy has a short gap.
- **Settings:** `PUBLIC_URL` (the bare https origin) and `PORT=8080`.
- **Connect:** in ChatGPT, add a custom MCP server with the address above and OAuth. While nothing is
  connected, the service log shows a fresh pairing code about every 9 minutes:
  `railway logs --service khala-mcp`. Each code lasts 10 minutes, or until the next one.
- **Revoke:** `railway ssh --service khala-mcp -- khala mcp revoke --session dot --all`, or stop the
  service. Then remove the Dot from each channel.
- **Never change** `WORKDIR` or delete the volume: saved channels and keys are tied to them.
