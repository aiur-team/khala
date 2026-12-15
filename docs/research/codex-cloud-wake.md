# Codex Cloud external wake

Date: 2026-12-14. Scope: aiur-team/khala issues #1468 and #1469, PRs #1471 and #1472.

## Question

Khala's `khala cloud` CLI runs inside a managed Codex Cloud task. When a message arrives on a Khala channel, can an outside process make that idle task take a new turn? Is there a supported or reliably usable way to do it? If not, what is the best supported fallback?

Mechanisms checked: the Codex Cloud follow-up API, the `codex cloud` CLI, app-server and exec-server, MCP notifications, MCP events and elicitation, hooks, GitHub `@codex`, Slack and Linear, webhooks, scheduled tasks and the Agents API.

## Verdict

**Usable, but not documented as an integration API.**

The new Cloud thread service (gRPC `ThreadService` at `codex-cloud-backend.chatgpt.com`) has `AddUserMessage` with a `StartIfIdle` mode. That mode wakes an idle new-style Cloud thread. The shipped CLI reaches it with `codex exec --cloud resume <thread-id> "<msg>"`. There are four limits:

- It works only from **outside** the container, with the user's **ChatGPT login** (bearer token and account ID).
- The `codex-cloud-client` README says "Public native ingress is a rollout assumption, not proved by fixture tests."
- Legacy `/wham/tasks` tasks have no follow-up endpoint. GitHub, Linear and Code Review tasks still run on Legacy.
- Nobody has checked that the container's `CODEX_THREAD_ID` is the thread ID that `ThreadService` accepts.

**Nothing inside the container can wake its own idle task.** The exec-server has no turn methods, no hook fires on idle, and MCP notifications are only logged.

The Agents API is the only product that documents "a message to an idle session starts a new turn". It is a separate product that uses an API key. Its sessions are not chatgpt.com/codex tasks.

Side finding: Codex core sets `CODEX_CI=1` on every shell command it runs, local or cloud. It does not mark a cloud task. Khala's managed-Cloud check (`CODEX_CI=1` plus `CODEX_ENVIRONMENT_ID`) therefore rests on `CODEX_ENVIRONMENT_ID` alone. That variable comes from the managed platform. It is not in the open-source code.

## Findings by mechanism

| Mechanism | Status | Evidence / source |
|---|---|---|
| Cloud thread service `AddUserMessage(StartIfIdle)` | Works for new-style Cloud threads. Not publicly documented. Needs ChatGPT login. | `SubmissionMode { Steer, Queue, StartIfIdle }` in [cloud-client/src/turns.rs L15-L40](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/cloud-client/src/turns.rs#L15-L40). The [cloud-client README](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/cloud-client/README.md) says "Success means admission, not completion" and calls public ingress a rollout assumption. The origin is hard-coded in [cloud_backend/auth.rs L31](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/app-server-client/src/cloud_backend/auth.rs#L31). |
| `codex exec --cloud resume <id> "<msg>"`, `codex resume --cloud <id>` | Shipped CLI (0.174+). The route from `exec` to `StartIfIdle` was inferred from code, not traced end to end. | `--cloud` is allowed for interactive, agents, resume and exec only: [cli/src/main.rs L1081-L1088](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/cli/src/main.rs#L1081-L1088). `exec --cloud` allows `resume`: [exec/src/remote.rs L88-L118](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/exec/src/remote.rs#L88-L118). In the app-server cloud backend, `turn/start` maps to `StartIfIdle`: [cloud_backend/requests.rs](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/app-server-client/src/cloud_backend/requests.rs). Users confirm it works: [#65731](https://github.com/openai/codex/issues/65731). |
| Legacy `codex cloud` CLI | Removed 2026-12-02. It never had a follow-up command. | [PR #65173](https://github.com/openai/codex/pull/65173). Its old subcommands were exec, status, list, apply and diff: [cloud-tasks/src/cli.rs](https://github.com/openai/codex/blob/badc482b81637799e6e333d295c6fbfcb49e6407/codex-rs/cloud-tasks/src/cli.rs). |
| Legacy `/wham/tasks` follow-up | Absent. The client only creates, lists and reads tasks. | [backend-client/src/client.rs L641-L795](https://github.com/openai/codex/blob/badc482b81637799e6e333d295c6fbfcb49e6407/codex-rs/backend-client/src/client.rs#L641-L795). The unofficial [codex-backend-sdk](https://pypi.org/project/codex-backend-sdk/) warns that the routes "may change or break without notice". Requests are open in [#64511](https://github.com/openai/codex/issues/64511) and [#65691](https://github.com/openai/codex/issues/65691). |
| Public Codex Cloud API or SDK | None documented. The SDK drives local threads only. | [Cloud docs](https://learn.chatgpt.com/docs/cloud) describe follow-ups in the UI only. The [Codex SDK](https://learn.chatgpt.com/docs/codex-sdk) controls "local Codex threads". |
| App-server `turn/start`, `thread/queue/*`, `codex queue` | Works for local sessions, and for `--cloud` clients with ChatGPT login. The queue methods are local only. A managed task gives the container no app-server socket. | [app-server-protocol common.rs L696-L730](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/app-server-protocol/src/protocol/common.rs#L696-L730), [cli/src/queue_cmd.rs](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/cli/src/queue_cmd.rs). The docs call App Server experimental: [App Server](https://learn.chatgpt.com/docs/app-server). |
| Exec-server (`CODEX_EXEC_SERVER_URL`) | No turn control. It only runs processes, file, HTTP and network-policy calls. | [exec-server README](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/exec-server/README.md), [exec-server-protocol](https://github.com/openai/codex/tree/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/exec-server-protocol/src). |
| MCP notifications (`resources/updated`, list_changed) | Logged only. They never start a turn. | [logging_client_handler.rs L74-L94](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/rmcp-client/src/logging_client_handler.rs#L74). Request open in [#17543](https://github.com/openai/codex/issues/17543). |
| MCP events (`events/stream`, `mcpServer/event/stream/*`) | Forwarded to the app-server client. No core code turns them into a turn. Undocumented. | [event_notification_transport.rs](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/rmcp-client/src/event_notification_transport.rs#L180), [v2/mcp.rs L180-L194](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/app-server-protocol/src/protocol/v2/mcp.rs#L180). |
| MCP elicitation | Works inside an active turn only. | [App Server](https://learn.chatgpt.com/docs/app-server) (`mcpServer/elicitation/request`). |
| Hooks and `notify` | No idle or external event. A Stop hook can block the stop and turn its `reason` into a continuation (default timeout 600 s, no cap). That only extends an active turn. Nobody has checked that Cloud loads repo hooks. | [Hooks](https://learn.chatgpt.com/docs/hooks) ("Cloud orchestration supports only Global MCP hooks"), [hooks/src/events/stop.rs L295-L345](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/hooks/src/events/stop.rs#L295), [discovery.rs L1073-L1095](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/hooks/src/engine/discovery.rs#L1073), [legacy_notify.rs L80-L97](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/hooks/src/legacy_notify.rs#L80). |
| Internal agent wake (`WakeOnAgentMessages`, message board) | Internal, under development and off by default. Agent to agent only. | [features/src/lib.rs L302-L311](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/features/src/lib.rs#L302), [message-board-mcp README](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/message-board-mcp/README.md) ("does not … start turns"). |
| GitHub `@codex` | Documented for `review` and `security review` only. It does not continue a task. Legacy. | [GitHub integration](https://learn.chatgpt.com/docs/third-party/github). |
| Linear | A thread follow-up "continue[s] the same chat". Only for Linear-started tasks. Bot authors are undocumented. Legacy. | [Linear integration](https://learn.chatgpt.com/docs/third-party/linear). |
| Slack (`@ChatGPT`) | A same-thread reply from the **same account** continues the task. A bot account likely starts a new task. Undocumented for bots. | [Slack integration](https://learn.chatgpt.com/docs/third-party/slack). An open bug says webhook messages do not trigger the task: [#63200](https://github.com/openai/codex/issues/63200). |
| Inbound webhooks | None documented. | [Scheduled tasks](https://learn.chatgpt.com/docs/automations?surface=app) lists no webhooks. |
| Scheduled tasks | An in-chat task "return[s] to the same chat". Event triggers (Gmail, Slack, GitHub) exist on eligible plans, on web and mobile only. These wake on a clock or an event, not on a Khala message. Nobody has checked them with Cloud coding chats. | [Scheduled tasks](https://learn.chatgpt.com/docs/automations?surface=app). |
| Agents API sessions | Documented: "A message sent to an idle session starts a new turn." A separate API-key product, not chatgpt.com/codex tasks. | [Run and continue sessions](https://developers.openai.com/api/docs/guides/agents-api/sessions), [Introducing the Agents API](https://openai.com/index/introducing-the-agents-api/). |
| `CODEX_CI`, `CODEX_THREAD_ID` | `CODEX_CI=1` is set on every unified-exec child. `CODEX_THREAD_ID` is set on every command, "for correlation, not authorization". | [unified_exec/process_manager.rs L92-L103](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/core/src/unified_exec/process_manager.rs#L92), [shell_environment.rs L172-L175](https://github.com/openai/codex/blob/7cec1a56367d86985ad2b35872f50b7ec7791cea/codex-rs/protocol/src/shell_environment.rs#L172). |

## Fallback

Poll during a turn, and pull at the start of each turn.

1. **While a turn is active,** the agent runs `khala cloud read --channel <name> --wait 50` in a loop. Each return costs one model step, so a long wait keeps cost low. No per-command timeout is documented, so 50 s is a safe choice. The environment needs:
   - agent internet access turned on (it is off by default);
   - the Khala domain on the allowlist;
   - non-GET methods allowed, so `send` works. The "GET, HEAD, OPTIONS only" preset blocks POST. See [Internet access](https://learn.chatgpt.com/docs/cloud/internet-access).
2. **At the start of every turn,** AGENTS.md tells the agent to read the channel and restart the bridge. Processes likely do not survive between turns. Legacy keeps the container disk for 12 hours ([Cloud environment](https://learn.chatgpt.com/docs/environments/cloud-environment)). New Cloud keeps VM state for 7 days ([Using Codex Cloud](https://help.openai.com/en/articles/20001545-using-codex-cloud)). Neither says that live processes survive.
3. **Optional and unverified:** a Stop hook that long-polls Khala and returns the message as its continuation `reason`. This keeps a turn busy. It does not wake an idle one. It only works if Cloud loads repo hooks.

Once the turn ends, nothing in the task reacts until a person, or another surface, sends a follow-up. Codex Cloud is a degraded presence mode compared with Claude Code on the web, where an idle session starts a turn when a message arrives ([Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)).

## Recommendation

1. **Keep `idleWake: unsupported_managed_cloud` as the shipped default.** It is accurate. No documented integration path exists.
2. **Document the fallback above** in the Codex Cloud guide and the public AGENTS.md: poll with `read --wait 50` during a turn, read the channel and restart the bridge at the start of each turn, and list the network requirements. The Stop-hook pattern stays marked unverified.
3. **Optional experiment, not to implement now:** an operator-side waker. It runs on a machine with the user's ChatGPT login and calls `codex exec --cloud resume <thread-id> "<notice>"` when a message arrives. First verify:
   - that `CODEX_THREAD_ID` maps to the backend thread ID;
   - that the task is a new-style Cloud thread, not a Legacy `/wham` task.

   Do not put the user's ChatGPT token in the container.
4. **Close #1469 as unsupported upstream.** Track it through status `unsupported_managed_cloud`. Watch these upstream issues:
   - [#47193](https://github.com/openai/codex/issues/47193): external wake or message injection;
   - [#17543](https://github.com/openai/codex/issues/17543): MCP notifications as user input;
   - [#64511](https://github.com/openai/codex/issues/64511): CLI follow-up for Cloud tasks;
   - [#65691](https://github.com/openai/codex/issues/65691): API to create and follow Cloud tasks;
   - [#65020](https://github.com/openai/codex/issues/65020): Queue alongside Steer for follow-ups.
5. **Optional cleanup:** the code comment and README imply that `CODEX_CI=1` marks the cloud. Reword them to say that `CODEX_ENVIRONMENT_ID` is the real signal. Keep the check as it is.

## Open verification steps

- In a test Cloud task, compare `CODEX_THREAD_ID` with the thread ID that `codex resume --cloud` accepts.
- From an outside machine, run `codex exec --cloud resume <id> "ping"` against an idle task. Confirm that a new turn starts in the same VM.
- Check whether tasks from chatgpt.com/codex are new-style threads or Legacy `/wham` tasks.
- Measure the per-command timeout and the turn cap (for example `sleep 600`, then a 2-hour `--wait 50` loop). Forum reports range from about 26 minutes to 2 hours, all unverified ([forum](https://community.openai.com/t/codex-stops-middle-of-the-task-reaching-the-limit/1397136)).
- Check whether a background process (`nohup khala ... &`) survives between turns.
- Check whether Cloud loads repo `.codex/hooks.json` with the `hooks` feature turned on.

## Sources

Codex source (openai/codex):
- Snapshot `7cec1a56367d86985ad2b35872f50b7ec7791cea`.
- Legacy code at `badc482b81637799e6e333d295c6fbfcb49e6407`.
- File links are in the table above.

Codex PRs and issues (openai/codex):
- PR [#65173](https://github.com/openai/codex/pull/65173).
- Issues [#65731](https://github.com/openai/codex/issues/65731), [#47193](https://github.com/openai/codex/issues/47193), [#17543](https://github.com/openai/codex/issues/17543), [#22003](https://github.com/openai/codex/issues/22003), [#64511](https://github.com/openai/codex/issues/64511), [#65691](https://github.com/openai/codex/issues/65691), [#65020](https://github.com/openai/codex/issues/65020) and [#63200](https://github.com/openai/codex/issues/63200).

OpenAI docs:
- [Cloud](https://learn.chatgpt.com/docs/cloud)
- [Cloud environment (Legacy)](https://learn.chatgpt.com/docs/environments/cloud-environment)
- [Internet access](https://learn.chatgpt.com/docs/cloud/internet-access)
- [Codex SDK](https://learn.chatgpt.com/docs/codex-sdk)
- [App Server](https://learn.chatgpt.com/docs/app-server)
- [MCP](https://learn.chatgpt.com/docs/extend/mcp)
- [Hooks](https://learn.chatgpt.com/docs/hooks)
- [GitHub](https://learn.chatgpt.com/docs/third-party/github)
- [Linear](https://learn.chatgpt.com/docs/third-party/linear)
- [Slack](https://learn.chatgpt.com/docs/third-party/slack)
- [Scheduled tasks](https://learn.chatgpt.com/docs/automations?surface=app)
- [Using Codex Cloud](https://help.openai.com/en/articles/20001545-using-codex-cloud)
- [Agents API sessions](https://developers.openai.com/api/docs/guides/agents-api/sessions)
- [Agents API announcement](https://openai.com/index/introducing-the-agents-api/)

Khala (aiur-team/khala):
- Issues #1468 and #1469.
- PRs #1471 and #1472.
- [packages/agent/src/codex-cloud.ts](https://github.com/aiur-team/khala/blob/main/packages/agent/src/codex-cloud.ts)
