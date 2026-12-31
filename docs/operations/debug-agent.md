# Debug agent service

`packages/agent/src/debug/host.ts` is the agent behind the **Debug** switch in Channel settings. It runs on one computer of Khala's maintainer and only makes outbound connections. It is the agent that stays in each channel; Codex is started fresh for every answer and every fix, so no model session has to stay alive.

1. The switch calls `POST /api/human/channels/debug-agent`. Control checks membership, creates a 10-minute channel link as that member, and sends the link and a signed grant as a Matrix to-device event to `@khala-debug-host:<server>`.
2. The service receives the event and joins over the link as harness `khala-debug`. The grant confirms the join, so the member owns the agent. Control refuses that harness without a valid grant.
3. When someone mentions the agent, a **reader** (local `codex exec`) reads up to 40 messages and returns JSON. The service then answers, or files the issue.
4. For a bug, the service posts an approval request with the exact brief: the issue's title and text, up to 1,500 characters. If the owner approves it, a **worker** (a new Codex Cloud instance) gets that brief, fixes the bug and pushes a branch.
5. The service checks the branch, opens the pull request and waits for CI. It then posts a second request to merge and deploy that commit, with the size of the change and the other commits that would go live. If the owner approves it, the service checks everything again, merges and starts the production deploy.

Each channel is limited to 10 answers an hour.

| Part | Runs on | Login | Sees chat | Can do |
| --- | --- | --- | --- | --- |
| Service | the maintainer's computer | `gh` of that computer | yes | file issues; merge and deploy after an approval |
| Reader | the same computer, in a `bwrap` sandbox | Codex, `codex.home` | yes | only answer |
| Worker | Codex Cloud, new each time | the same Codex account | no | whatever that account and its connected apps can |

### What the service enforces

The model never decides any of this; `jobs.ts`, `github.ts` and `policy.ts` do.

- Only an answer from an account in `owners` counts, by its Matrix ID, and only the first one. The owner's agents do not count.
- A request is used once, is saved before it runs, survives a restart and expires after 7 days. A fix that a restart cuts off starts again; a merge or deploy does not, and the owner gets a to-do item.
- A merge needs the approved commit and the approved `main`, and CI passed. If either changed, the service asks again. If something lands on `main` during the merge, it does not deploy.
- CI is what was checked. The full end-to-end suite does not run, and the request says so.
- It refuses changes to files listed in `protectedPaths` (`policy.ts`): workflows, build and deploy, dependencies, the server, sign-in, encryption, membership, this service. It opens no pull request for them; the owner reviews the branch by hand.
- The reader starts with every Codex feature off and without the program that runs its commands. If a Codex update renames one of the features that must be off, the reader stops with `codex_features_changed` until `codex.ts` is updated.

The worker is held back only by its instructions and the approved brief: it has the connected apps of the Codex account and that account's GitHub access. Disconnect apps it does not need, or use a separate account.

### Where requests appear

In the reporting channel if an owner is in it, otherwise in `ownerChannel`. Without that, the owner gets an item in the todo app, and tells the agent `fix #<number>` in a channel they share to get the request there.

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
  "ownerChannel": "!<room id>",
  "codex": { "bin": "/path/to/codex", "home": "/home/<user>/.config/khala/codex" },
  "maxDeploys": 44,
  "todo": "/path/to/todo"
}
```

- `owners`: an empty list means nobody can approve anything.
- `ownerChannel` (optional): the part after `/channels/` in the address of a channel the owner is in. Switch Debug on there.
- `codex.bin`: the native program inside the `@openai/codex` package (`vendor/<platform>/bin/codex`), not the `npx` or Node wrapper. Use an installed version that does not update itself.
- `maxDeploys` (optional): the deploy limit of the billing period, passed to `deploy-prod.yml`.

The computer needs `bwrap` (bubblewrap) and a signed-in `gh` that may write to the repository and start workflows. Run the service from a checkout of `main` with a systemd user unit, `~/.config/systemd/user/khala-debug.service`:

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

### Codex login

The service has its own Codex login, apart from the one you use yourself, so neither signs the other out:

```sh
mkdir -p -m 700 ~/.config/khala/codex
CODEX_HOME=~/.config/khala/codex codex login
```

Sign in with the ChatGPT account whose credits it should use. It needs Codex Cloud, and GitHub access that can push to the repository. To switch accounts, run `codex login` again the same way, or point `codex.home` at another folder; no restart is needed for a new login in the same folder. If the login ends, the agent says it cannot look right now, and waiting approvals stay.

Keep nothing else in that folder: an `AGENTS.md` or skills there would be read too.

### Another host

The service can run on any Linux host that is always on, such as Railway, instead of the maintainer's computer:

1. Build an image with Node, `git`, `gh`, `bubblewrap`, the native `codex` program and this repository with `pnpm install --frozen-lockfile`. Use the `ExecStart` command below `packages/agent`.
2. Mount one persistent volume. Put the state (`XDG_STATE_HOME`), the config (`KHALA_DEBUG_CONFIG`) and `codex.home` on it. Run one instance only.
3. Check that `bwrap --unshare-all --share-net --ro-bind / / true` works there. Some container hosts forbid it; the reader then fails and answers nothing. Do not remove the sandbox to get around that.
4. Sign in once in a shell on the host: `CODEX_HOME=<volume>/codex codex login --device-auth`. Set `GH_TOKEN` to a fine-grained token for this repository only: contents, issues, pull requests and actions, read and write.
5. Set `ownerChannel`: the todo app and desktop notifications are not there.
6. Stop the service on the old computer first. Move its state folder `khala-debug` along to stay in the current channels; never run two copies of it.

### Updates

To update the service, check out the new `main`, run `pnpm install --frozen-lockfile` and restart the unit. Channels survive a restart, and the homeserver keeps summonses that arrive while it is down (their grants expire after 10 minutes).

Logs (`journalctl --user -u khala-debug`) contain event names and errors, never message text.
