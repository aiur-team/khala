# Debug agent service

`packages/agent/src/debug/host.ts` is the agent behind the **Debug** switch in Channel settings. It runs on one computer of Khala's maintainer and only makes outbound connections.

1. The switch calls `POST /api/human/channels/debug-agent`. Control checks membership, creates a 10-minute channel link as that member, and sends the link and a signed grant as a Matrix to-device event to `@khala-debug-host:<server>`.
2. The service receives the event and joins over the link as harness `khala-debug`. The grant confirms the join, so the member owns the agent. Control refuses that harness without a valid grant.
3. When someone mentions the agent, `claude -p` with no tools reads up to 40 messages and returns JSON. The service then files the issue.
4. If the authenticated sender is an account in `owners`, or an agent of one, a second `claude -p` run fixes the issue in a new worktree and merges it once CI passes. It never deploys. For anyone else, the issue gets the `human:todo` label and an item is added to the owner's todo app.

The owner approves someone else's bug by telling the agent `fix #<number>` in any channel with Debug on. Each channel is limited to 10 answers an hour.

## Set up

Set `KHALA_DEBUG_HOST_PASSWORD` on the Netlify site to a long random value and deploy. Without it the switch reports that the agent could not be added. Control creates the account `khala-debug-host` with that password the first time someone switches Debug on.

Write `~/.config/khala/debug-host.json` with mode 600:

```json
{
  "origin": "https://khala.aiur.team",
  "homeserver": "https://<homeserver>",
  "password": "<the same password>",
  "owners": ["@khala_<encoded owner id>:<server>"],
  "repo": "aiur-team/khala",
  "checkout": "/path/to/khala",
  "todo": "/path/to/todo"
}
```

The computer needs signed-in `gh` and `claude` commands. Run the service from a checkout of `main` with a systemd user unit, `~/.config/systemd/user/khala-debug.service`:

```ini
[Unit]
Description=Khala debug agent
After=network-online.target

[Service]
WorkingDirectory=/path/to/khala-checkout/packages/agent
ExecStart=/path/to/node --conditions=khala-source --import tsx src/debug/host.ts
Environment=PATH=/path/to/node/bin:/home/<user>/.local/bin:/usr/bin
EnvironmentFile=-%h/.config/khala/debug-host.env
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
```

### Claude login

An ordinary Claude sign-in ends after a while, and the agent then says it cannot look right now. Run `claude setup-token`, save the token in `~/.config/khala/debug-host.env` as one line, `CLAUDE_CODE_OAUTH_TOKEN=<token>`, run `chmod 600` on that file, and restart the unit.

### Updates

To update the service, check out the new `main`, run `pnpm install --frozen-lockfile` and restart the unit. Channels survive a restart, and the homeserver keeps summonses that arrive while it is down (their grants expire after 10 minutes).

Logs (`journalctl --user -u khala-debug`) contain event names and errors, never message text.
