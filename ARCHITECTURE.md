[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org)

# mcp-agent-portal

**Unified MCP gateway + AI agent runtime.** A single MCP server exposes Agent Portal orchestration tools and selected public child MCP tools. Internal execution servers such as `agent-pool-mcp` stay behind Agent Portal instead of appearing as external MCP tools. Runs a web dashboard in parallel for visual management, agent chat, and live monitoring.

```
┌─────────────────────────────────┐
│  IDE Agent                      │  ← Claude, GPT, Antigravity, etc.
│  (Antigravity / Cursor / ...)   │
└────────────┬────────────────────┘
             │ MCP (stdio)
┌────────────▼────────────────────┐
│  mcp-agent-portal               │  ← This server
│  (MCP aggregator + web UI)      │
└──┬────────┬────────┬────────────┘
   │        │        │
   ▼        ▼        ▼
 project  agent    context        ← Child MCP servers
 -graph   -pool    -x-mcp           (stdio, auto-spawned)
```

> [!TIP]
> Add one entry to your MCP config and use Agent Portal as the orchestration gateway. Public child tools are discoverable through the gateway; Agent Pool is reserved for Agent Portal's own chat/task execution path.

## Singleton Architecture

Agent Portal runs as a **detached singleton backend** shared by all IDE instances. This is the fundamental design principle — one backend, many thin proxies.

```
IDE Window 1 ──stdio→ index.js ──WebSocket──┐
IDE Window 2 ──stdio→ index.js ──WebSocket──┼──→ Singleton Backend (detached)
IDE Window 3 ──stdio→ index.js ──WebSocket──┘    port: random, pid in port file
                                                  │
           Web Dashboard ◀──HTTP/WS──────────────┘
             http://portal.local/                  │
                                              ┌────┴─────┐
                                              ▼          ▼
                                          project-    agent-
                                          graph       pool
```

### Lifecycle

1. **First IDE window**: `index.js` runs `ensureBackend()` → no port file found → spawns detached `backend.js` → waits for port file → connects thin stdio↔WS proxy.
2. **Subsequent IDE windows**: `ensureBackend()` finds port file in `~/.local-gateway/backends/` → validates PID is alive AND port accepts TCP → connects proxy.
3. **Backend restart**: Only triggered by explicit `--force` flag or npm version mismatch. **Source file changes never trigger restart** — this is critical for multi-instance stability.
4. **Zero-Zombie**: The backend outlives IDE windows. On SIGTERM/SIGINT, it removes its port file and stops all child processes.

### Restart Safety Rules

> [!IMPORTANT]
> The `ensureBackend()` function follows strict safety rules to prevent cascade failures:
> - **Never kills a running backend due to source file changes** — other IDE instances depend on it.
> - **TCP health check** before returning a port — prevents connecting to a dead/initializing backend.
> - **PID liveness check** via `process.kill(pid, 0)` — cleans up stale port files from crashed backends.
> - Version `0.0.0` (dev mode) is never treated as a mismatch — prevents restart loops during development.

### Port File Protocol

Each backend writes a JSON port file to `~/.local-gateway/backends/portal-<hash>.json`:

```json
{
  "port": 63288,
  "pid": 87544,
  "project": "/path/to/workspace",
  "name": "mcp-agent-portal",
  "version": "1.0.0",
  "startedAt": 1777723454556
}
```

The hash is derived from `md5(absoluteProjectPath).slice(0, 8)`. Multiple workspaces can have independent backends.

### Workspace Registration

When an IDE connects, the MCP `initialize` message carries `params.roots` — the workspace directories the IDE has open. The portal extracts these roots and automatically:

1. Creates a project entry in `~/.agent-portal/agent-portal.json` (deduplication by path)
2. Adds it to the active project tabs
3. Broadcasts `projects.opened` to the web UI for real-time tab creation

This means each IDE window registers its **own workspace**, not the portal's install directory.

## Dual Mode

Agent Portal provides two interfaces to the same singleton backend:

| Mode | Transport | What you see |
|------|-----------|-------------|
| **IDE** | stdio (JSON-RPC over stdin/stdout) | Agent Portal tools plus selected public child MCP tools |
| **Web** | HTTP + WebSocket | Dashboard, Marketplace, AI Chat, live monitoring |

### IDE Mode (stdin/stdout)

When `process.stdin.isTTY === false` (launched by IDE):

1. `console.log` is redirected to `stderr` (stdout is reserved for JSON-RPC)
2. `ensureBackend()` finds or spawns the singleton backend
3. `startStdioProxy(port)` creates a raw TCP→WebSocket bridge to `/mcp-ws`
4. IDE JSON-RPC flows: `stdin → maskAndFrame → WS → backend → WS frame → stdout`

### Terminal Mode (attached)

When `process.stdin.isTTY === true` (run from terminal):

- Backend runs directly (attached, not detached)
- Supports `--master` and `--connect` flags for distributed mode
- Web UI starts on the same process

## MCP Smart Gateway

The portal does **not** expose all child tools directly. Instead, it presents a **Smart Gateway** with meta-tools:

| Meta-Tool | Description |
|-----------|-------------|
| `discover_tools` | Search public child tools by keyword, tag, or server name |
| `call_tool` | Proxy a call to a public child tool by name |
| `get_portal_status` | Health, server list, tool counts, available tags, and development map |
| `create_chat` | Create an Agent Chat session in the web UI |
| `send_chat_message` | Send a message to an existing chat session |
| `resume_chat` | Continue a chat and start a portal-managed orchestration run |
| `list_chats`, `get_chat`, `get_chat_messages` | Inspect portal-owned chat state |
| `update_chat`, `delete_chat`, `set_chat_session` | Manage chat routing and session metadata |
| `get_chat_task_result` | Read a chat task result with final-agent-message projection, safe runtime summary, and development map |
| `cancel_chat_task`, `finish_chat_task` | Control a chat's active task through Agent Portal; an agent run only for tasks of its own project or its own delegates |
| `create_goal`, `list_goals`, `select_goal`, `complete_goal`, ... | Manage orchestrator goal lifecycle |
| `get_orchestrator_status` | Orchestrator state, public MCP surface, internal runtime health, and development map |
| `get_development_map` | Return the safe orchestration map: subagents, tasks, latest tools, usage, liveness, and prompt hints |
| `list_git_changes`, `get_git_diff` | Read-only uncommitted Git changes of a project: changed files with line counts, and one file's unified diff |
| `remember` | Save key-value pair to persistent memory |
| `recall` | Query persistent memory by key substring |

When an IDE sends `tools/list`, it receives Agent Portal meta-tools with dynamic hints about available public child tools. The `call_tool` meta-tool routes only to public child servers using `ToolIndex`; `agent-pool-mcp` is filtered at the server boundary and is not indexed for external MCP discovery or calls. Agent Portal still owns orchestration controls for chats, goals, active tasks, and status through portal-named tools.

`get_portal_status`, `resume_chat`, `get_chat_task_result`, `get_development_map`, and `get_orchestrator_status` return a bounded `developmentMap`. The map includes a `subagentMap` with chat nodes, delegation edges, and a nested tree; bounded `tasks`; latest tool usage with timestamps and durations; aggregate usage; prompt hints; and runtime content. Internal execution servers are never presented as public MCP servers or public child tool owners.

### MCP Aggregation Flow

```
IDE → tools/call { name: "call_tool", arguments: { name: "get_skeleton", arguments: {...} } }
  → MCPMultiplexer → ToolIndex.get("get_skeleton") → "project-graph"
  → proxyManager.sendToChild("project-graph", { method: "tools/call", params: { name: "get_skeleton", ... } })
  → child stdout → handleChildMessage → rewrite ID → sendToIde → stdout → IDE
```

## Internal Agent Runtime

Agent Portal runs multiple CLI agents **in parallel** through its internal `agent-pool-mcp` execution server. External MCP clients do not call Agent Pool tools directly; they use portal-owned chat and orchestration tools such as `create_chat`, `resume_chat`, `get_chat_task_result`, and `get_development_map`.

```
┌───────────────────────────────────────────────────────┐
│          INTERNAL AGENT RUNTIME (parallel)            │
│                                                       │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌─────────┐ ┌────────┐ │
│  │ Antigrav │ │ Antigrav │ │ Claude#1 │ │OpenCode │ │ Codex  │ │
│  │ codegen  │ │ refactor │ │ review   │ │ research│ │ agent  │ │
│  └────┬─────┘ └────┬─────┘ └────┬─────┘ └────┬────┘ └───┬────┘ │
│       └──────┬─────┴──────┬─────┴──────┬──────┬──────┘ │
│              ▼            ▼            ▼             │
│  ┌─────────────────────────────────────────────────┐ │
│  │  MCP Tool Router — shared across all agents     │ │
│  │  local tools + proxied tools + remote tools     │ │
│  └─────────────────────────────────────────────────┘ │
└───────────────────────────────────────────────────────┘
```

### Execution Architecture

> [!NOTE]
> The portal owns the public orchestration path. `agent-pool-mcp` is the primary internal execution server for providers such as Antigravity, Claude Code, Codex, and OpenCode. Claude Code model selection stays on native aliases and current Claude IDs surfaced by Claude Code, while DeepSeek V4 lanes run through OpenCode provider models such as `deepseek/deepseek-v4-pro`. Direct adapters under `src/node/adapters/` are fallback/diagnostic runners and are not a public MCP delegation surface.

### Capacity and completion

Every agent start, on every launch path (Agent Pool `delegate_task`, `consult_peer`, scheduled runs and pipeline steps, and the direct adapters behind `/api/adapter/run`), passes one host admission policy in `packages/agent-pool-mcp/src/runner/host-admission.js`: provider cooldown, the optional concurrency limit, host memory and CPU, and an agent limit derived from the measured headroom. No default sets a number of parallel runs: a board or stage `parallelLimit` exists only when someone sets it (`null` removes it), except the publishing stage, which runs one card at a time because every card pushes the same base branch. When the first profile of a resource group has used up its provider, the group's next free profile starts instead, if the group rotates on errors and that provider enforces the protection the run needs. A refusal is a wait, not a failure: board cards stay in the durable admission queue with a `capacity` waiting reason, Agent Pool tasks and direct adapter requests wait until admitted, and scheduled work is deferred to a later tick. There is one capacity queue, Agent Pool's slot ledger: it reserves slots atomically against the host load and orders waiters by priority and by the running count of their project, so projects share the host fairly. The board keeps only the workflow order (dependencies, priority inheritance, board modes) and passes `admission_id`, `admission_project` and `admission_priority`; it never admits on its own. A missing agent CLI is a wait with a growing delay (`cli_missing`); the board shows one notice per CLI, however many cards wait for it. Every wait has a class the views show (`waitClass`: resource, quota, dependency, context, orchestrator, approval, owner or recovery). Completion is an event, not something to poll: `GET /api/workflow-board/card/wait` answers when a card settles, and the tracker queue raises `task_done` and `task_failed` alerts.

### Providers and model routing

One enabled-provider configuration, `agentPortal.providers = { "enabled": [...], "default": "..." }` in `agent-portal.json`, decides which providers may run (built in: Claude Code only). Agent Pool (`packages/agent-pool-mcp/src/runner/provider-policy.js`) refuses a provider that is not enabled on every launch path, including `consult_peer`, schedules, pipeline steps, host admission and the direct adapters (plugin adapter types such as `model-pool` included); a refusal is a failure, not a capacity wait, and a disabled provider is never a fallback. On the board a refused route returns the card to the project orchestrator with its reason instead of entering recovery and retrying ([docs/autonomous-board-worktrees.md](docs/autonomous-board-worktrees.md)). The resource policy (`agentPortal.modelRouting` over the built-in defaults in Agent Pool's `model-routing.js`) decides the provider, exact model, tier, ceilings and run limits of every run. It has five layers, least to most specific: global (default provider, tier ceiling, tool ceiling, stage tiers, run limits, escalation steps, consultations, the observed-model action), project (`projects[id]`: provider, lower ceilings, stage and role tiers, model pins, limits), role, stage and task (the card's or caller's provider, model, complexity, escalation and authorization). A later layer overrides an earlier one only inside the ceilings: a project may lower the tier or tool ceiling, never raise it, and a tier above the ceiling or a premium model needs an authorization record. That record is the card's `modelAuthorization`, which only a person can write, else a standing approval in the installation's policy: `premiumRoles` (one role, listed stages and exact models) or `premiumStages` (a whole stage). A role approval applies only to stages the board starts, and only to the role in the orchestrator's recorded role choice for the stage or to an agent the board connects to the stage column; the choice counts as it is recorded, whoever recorded it, and the run shows it (`roleRouting`) next to the approval. Another name on the card or in a call gives none, and a project cannot add one. The run keeps the approval it used with its source (`card`, `role:<role>` or `stage:<stage>`). Deterministic operations get no model. `modelRouting.reasoningEffort` (`{ "default": "low", "stages": { "audit": "medium" } }`; levels `low`, `medium`, `high`, `xhigh`, `max`; unset by default) is the standing reasoning effort of Claude Code runs, per stage with a default. It applies to every Claude launch path, native sub-agents included, and caps the effort a task, resource group, agent definition, chat, schedule or pipeline step asks for: a lower request is kept, a higher one is lowered and the run says so. A turn typed in a chat runs under the `delegate` stage (the direct adapter under `chat`), so only the default or that stage's entry reaches it.

Ownership is split in two, with one decision point. The Portal resolves the policy (`src/node/resource-policy/resolve-route.js`) for board stages, project orchestrator turns, chat delegations and the direct adapters, and sends the resolved route with the launch; every value carries the layer it came from (`sources`) and the run records it (`routing`). Agent Pool enforces the route mechanically on every launch, retry and resume (`packages/agent-pool-mcp/src/runner/execution-route.js`, `launch-preflight.js`): enabled provider, exact model of the declared tier, tier ceiling and authorization, tool ceiling, hard limit, consultations, and the provider availability record (`provider-availability.js`). Its own launch paths without a Portal route (`consult_peer`, schedules, pipeline steps) take the global stage entry of the same policy and pass the same check. A Claude Code run stops and the provider's next launches are refused when the CLI reports an API-key login or extra usage (rules: [Paid usage](packages/agent-pool-mcp/GUIDE.md#paid-usage)); a rejected usage window waits until it resets. Every model the CLI reports is compared with the route as it appears, on every launch path (`model-watch.js`): an unauthorized model (premium, above the route's tier, unknown, or any other with `observedModel.deviations: 'none'`) stops the run at once without a fallback, and the board returns the card to the project orchestrator without a retry; an allowed deviation records an alert or fails the run (`observedModel.onMismatch`). The run keeps the requested and actual models (`routeCheck`), and the inspector shows them.

The resource editor (Resource Groups panel, policy view: `web/panels/GroupManager/ResourcePolicy.js`) edits enabled providers, the exact model of each tier, every layer and the soft and hard run limits per stage (default 600 and 1200 seconds; the hard limit stops a run that is quiet for that long, or one that reaches its ceiling, twice the hard limit by default), shows which stage limits each launch path uses (`run-limit-map.js`; limits count from the process start, so a wait for capacity is excluded), and previews the effective route of each stage for a project, role and complexity with the layer of each value and Agent Pool's launch verdict, before saving. It saves through `/api/settings/resource-policy` with the loaded revision, and Agent Pool reads the policy on every launch, so a saved change applies to the next eligible run without a restart.

### Workflow capabilities

Workflow steps name capabilities (image, speech, vision, custom), kept apart from the executor guarantees of the routing policy. `agentPortal.capabilities` routes them to resources through layers that only narrow. Each task intake resolves a capability grant from the explicit role grants (`roleGrants`), narrowed by the workflow and the request under the global and project limits, beside role, skills and context, and puts it into the task scope. The per-task secret binds that scope on the server. The hub's `capabilities` door lists and invokes only granted capabilities, and Agent Pool checks the grant before any lease or dispatch. Agents propose approval or reassignment requests; a person or a role with decide authority decides, never the requesting task. Details, refusal reasons, extensions and a runnable demo: [docs/capabilities.md](docs/capabilities.md).

### Project orchestrator sessions and stage boundaries

Each project has one durable orchestrator chat and provider session (`src/node/project-orchestrators.js`,
keyed by project id or base repo, stored in the `projectOrchestrators` collection). Orchestrate and scope
turns of every card of the project resume that session in the base repo, one turn at a time (a busy session
is an `orchestrator_busy` admission wait), and each turn is one process that exits: nothing runs between
turns. One turn at a time holds across Portal processes sharing the state directory: a turn takes the
project's lease file (`project-orchestrators/<key>.lease` next to the state snapshot,
`src/node/orchestration/orchestrator-lease.js`) and releases it when its run settles; a lease left by a dead
process or a settled run is taken over. The session belongs to the project and provider, not to a model: a
tier change or an escalation resumes it on the newly routed model, and a provider change starts a new chat
that keeps the previous one in `previousChatIds`. The board records the stage protocol on each run. Tool
runs request a handoff through `workflow_board` `request_stage` with the card, run, stage and plan. The
board rechecks authority and gates at successful settlement before applying the handoff. A denied tool
request cannot fall back to a text directive. Legacy or non-capable runs use a final `NEXT_STAGE` directive.
See [autonomous board worktrees](docs/autonomous-board-worktrees.md) for the stage contract. A turn on a
card with a pending or recorded commit decision holds the card; executor chats are children of the project
orchestrator chat, and execute, audit and publish keep card-owned chats and worktrees.

Agent Pool enforces the stage boundary inside Claude Code runs (`packages/agent-pool-mcp/src/runner/claude-run-guard.js`, per-run flags only) and Codex runs (`packages/agent-pool-mcp/src/runner/codex-run-guard.js`, the same rules through Codex's hook configuration): orchestrate and scope runs lose the editing tools, and a PreToolUse hook refuses writes and non-read-only shell commands, also inside native sub-agents. Native sub-agents stay available, forced onto the routing policy's `nativeSubagents` model with a concurrency limit, a per-run count, the allowed agent types and host admission per start, and their usage and guard refusals are recorded on the run. A sub-agent call the native path cannot hold to the same role, model, tools, load and accounting (another agent type, or a model above its tier) is refused with the hint to delegate a managed Claude Code child through the Portal instead (`subagent-routing.js`). A column's `automation.skills` adds Team Memory skills to the role context of its runs (`stage_skills`). The project orchestrator assigns the relevant skills per stage before dispatch (`update_item` with `patch.skillSelections`, keyed by column id, each item `name: reason`, from the catalog with revisions in its run context); the board passes the selection of the card's current column to every run of that stage, audits included (`src/node/team-memory/skill-assignment.js`, `skill-delivery.js`). Each run records the skills it received with their source and reason, or the reason for an empty selection, and a run whose mandatory skill is missing or undelivered is refused. For a stage listed in `modelRouting.readOnlyStages` the board also pins the card's checkout (HEAD and a digest of its uncommitted changes) when the run starts and compares it when the run settles (`src/node/workflow-read-only-check.js`); a changed checkout fails the run. An audit may therefore run any build, test or browser check and write temporary files outside the checkout. Agent runs do not inherit the port this Portal listens on, and the run guard refuses commands that would stop the Portal's processes (`packages/agent-pool-mcp/src/runner/process-guard.js`). With `agentScope` on, a run reads the Google files its card links to besides Team Memory, never the trackers, which stay with MAIN's intake and reporting ([docs/google-workspace.md](docs/google-workspace.md)).

### Stage roles and rework

The orchestrator chooses the agents of the execute and audit stages with `workflow_board` `update_item` and `patch.metadata.roleChoice`, `{ execute: { agent, reason }, audit: { agent, reason } }`; each stage is merged on its own. The run guard lets an orchestrate turn make that call for the card it works on and no other card edit (`workItemId` of the task scope), and a top-level `metadata` on `update_item` is refused with the patch path. The next stage runs as the chosen agent (source `orchestrator`). The agents of an execute column are the set the board selects from on its own: the orchestrator may choose any specialist role there except the orchestrator itself, and the choice never changes the column. An audit choice outside the audit column's agents is refused, and an audit never runs as an executor of its card.

A rework resumes the session of the newest executor run that completed, or that ended in error after a final answer or after its run limit stopped it (the delegate wait is an inactivity limit: a run whose chat or task still shows fresh activity, or whose worker process still runs, is kept, not marked lost), when the run is compatible: same agent, same worktree and the same model family. A run the run limit stopped keeps its partial work in its worktree; the rework brief says it was stopped and lists the acceptance criteria still to meet. An unpinned route keeps the model the executor ran with. The rework delta carries the findings of the newest audit verdict: a board audit run whose COMPLETION_PROOF is FAIL, or the owner's independent review when it requested changes. A FAIL that a later PASS or approval followed is superseded, a passing report is never a finding, and the recorded rejection reason is used only when no audit verdict exists. It also carries the acceptance criteria that changed since the executor run started. An incompatible rework starts a fresh session with `new_session`, and its run records `sessionContinuity` with the reason. A compatible rework also leaves the session of an executor run that ended normally in two cases. `context_too_large`: its context reached `freshSessionTokens` of the board's `automation.checklistLoop` (150,000 when never set, `null` for no limit), also while the checklist loop is off; an unknown size keeps the session. `no_change`: its recorded artifact revision equals that of the completed executor run before it; the first run of a card with its own worktree is compared with the empty change of that worktree. A first such run that ended `blocked` or `needs_human` keeps the session, because the rework answers it. The first executor run of a card without a worktree has nothing to compare with, and research cards and cards whose deliverable is a result are not compared. The run records the session it left as `leftSession`, so a retry does not return to it when the fresh run ended before it reported a session of its own. The fresh session gets the full work brief with the current plan, the handoff, the findings and the previous answer, and the ids of the runs whose recorded stage request keeps an earlier plan. Its owner guidance is every reply the board events record as the owner's, oldest first with time; a text that is cut or left out for size is named with the way to read it. The author the server derived decides: replies of agents and notes of the host are not part of it, and an older reply whose origin is not recorded is named by its id only. A relayed tracker answer repeats the whole row, so only the newest relay on the card counts as the text of the row, and the earlier ones are named by time, revision and comment id as versions that are not the current text. In the quoted texts of the brief only a line that holds nothing but a quote marker is changed. A message typed directly into the worker chat is not included, because the chat does not record who wrote it. After two such runs in a row the orchestrator's turn states their number. Read-only runs and attempts that were paused, lost or stopped by a limit are not affected by these two rules. An automatic continuation is not affected by `no_change`; with the checklist loop on, the size limit applies to each of its executor runs. A resumed session with no transcript is not replaced by a fresh one on its own: for a card, the project orchestrator or MAIN decides once how it goes on (see [Recovering a conversation or a failed run](docs/autonomous-board-worktrees.md#recovering-a-conversation-or-a-failed-run)). After an approved new session the chat and the task keep the id it reports. A delegate that times out keeps the run's chat on the run, the card and the recovery record.

A run is ended by the liveness watchdog only in two cases, and its record names the case in `lostReason`. `exited`: the worker process of its runtime task is gone and the task shows no activity for the freshness window (10 minutes). `quiet`: the run is silent past the run limit (15 minutes) with no live worker, or a live worker is silent past its route's own ceiling: the route's hard limit times the hard timeout multiplier, plus the 10-minute freshness window. A route that records no hard limit has no board ceiling, and Agent Pool's hard limit ends such a worker. A run with a live worker inside the ceiling is never marked lost. A run's activity is the newest of its task's update, last event and completion stamps, because Agent Pool stops moving the update stamp while a worker streams. After a delegate soft timeout (600 s) the Agent Pool task stays running until its one final result; the run stays `running` and ends as that result says. A task record that an earlier Agent Pool settled as done at its soft timeout completes no run: the run waits with the named wait `waiting_live_worker` (`liveWorkerWait` carries the pid) while the process lives, and ends as an error after it. Only a task of a run still in flight can be lost: the task of a finished run that Agent Pool purged raises no `needs_audit` and starts no run. A card runs one executor at a time: an execute dispatch waits (transient admission) while any run of the card still has a live worker, and a card with a recorded commit decision starts no execute run. While that decision still matches the audited artifact the release tail closes the card, and only new input starts another orchestrator turn. The worktree keeps its recorded base while the decision is open, and a checkout that did not follow the base records its fork point, so other work landing on the base does not invalidate the audit. A base change of a file the card also changes does: the card is audited again. The same holds for a submodule pin that both change. A base that holds the same content as the card, such as after the card's own merged commit, is no such change. An escalation `insufficient_permission` whose refusal says the artifacts changed after the audit (the commit gate's audit refusal; an approval refusal is answered by a fresh `commit_review`) is answered by the board with a new audit run, not by an execute run. The board invalidates the card's passed audit check, clears its commit-decision hold, and dispatches the audit of the card in its audit column; this also applies to a card waiting for its commit decision, where the refusal keeps its kind instead of becoming `needs_decision`. The escalation is cleared only once that audit run is delivered; otherwise it keeps an accrued attempt and backoff, and the board restarts such an audit at most three times per card (`staleAuditRestarts`), after which the escalation returns to the orchestrator.

### Technical context and delegation limits

Code stages get a model-free Project Graph step (`src/node/project-graph/`): before work (orient: skeleton of the scoped directories, usages, deps and expand of their symbols) and after edits (check: deadcode, complexity and similar on the changed files, each dead code lead checked against its real consumers with `git grep`, tests, `.mjs` files and method calls included). `modelRouting.technicalContext` picks the stages of each phase (default: orient for scope, orchestrate and execute, check for audit). The findings are tied to the checkout's working revision (HEAD plus a digest of uncommitted changes); the card keeps the last record of each phase and reuses it only while revision, scope and the bundled analyzer source fingerprint match. The run records the commands and findings. Chat delegations with files get the orient phase. Each step runs the bundled project-graph-mcp in one separate process in the checkout, passes the scanned directory to `usages`, `deps` and `expand` (without it they resolve against the workspace's last skeleton path, which a concurrent scan may replace) and keeps the graph cache in its own temporary directory; card worktrees still exclude the cache file that older versions wrote into the scanned directory.

The delegation limits are part of the resource policy (`modelRouting.delegation`, per project under `projects[id]`, which only lowers them; defaults in Agent Pool's `delegation-limits.js`): depth, children per parent, runs and the API-equivalent estimate under one root card, retries of a failed run, consultations per initiator, and complexity levels eligible for a shorter plan. The board applies the lower of the policy and its own `rootConvergence` at admission; a chat delegation or `create_chat` below `maxDepth`, past `maxChildren` or back into its own lineage is refused before a chat exists. For a complexity listed in `skipPlanning`, the orchestrator can reuse the task as its plan. Execution still needs an explicit stage request. `request_consultation` asks a peer once on the consult route and returns the verdict to the run that asked, which owns the decision; Agent Pool runs it as a child of that run's task, adds its API-equivalent estimate there, and refuses a consultation from a consultation or past the per-initiator limits. The resource editor shows every bound with its enforcement: enforced, enforced at launch only (the estimate limit: a running run is not stopped), or only measured (usage and estimates). A USD figure is the CLI's API-equivalent estimate, never a charge; the views label it so.

A consultation has a mode: `advisory` (the default, no tools), `investigative` (read-only tools on the resources it is granted) or `review` (an independent read-only review against the acceptance criteria and artifacts it is given). The resource policy sets them in `modelRouting.consultations` on the global and project layers and their role and stage entries (enabled, default mode, allowed modes, readable resources: `teamMemory`, `projectFiles`, `projectGraph`, `git`); a card narrows them further with `metadata.consultation`, which the board passes as the task layer of the run's scope. Every layer only narrows what it inherits. The resource editor edits these entries and previews each stage's resulting mode and resources; Agent Pool resolves and enforces the grant for each consultation (its ARCHITECTURE.md).

### Docs result delivery

A card may name a result document (`metadata.resultDocument`, set by the tracker intake from a row field). Only a document the installation allows takes a result: `plugins["google-workspace"].resultDelivery.allow` lists documents and folders (a folder matches through the document's Drive parents), and without a list no document is allowed. A card naming another document is refused before its run starts and returned to the project orchestrator, without any call to that document. Otherwise the first delegation of each task input revision records the document revision the work starts from; when the card closes, the host appends the result at the end of the body with that revision as Google's required revision, reads the document back and checks that the revision advanced and the block is there (`src/node/google-workspace/doc-result-delivery.js`). A marker line per card run makes a retry idempotent, a result of an older input revision is never written, and a changed document, a refusal or an uncertain write returns the card to the project orchestrator with its reason while its partial results stay on it. Setup and permissions: [docs/google-workspace.md](docs/google-workspace.md).

### MAIN, checkpoints and tracker events

MAIN is one logical orchestration session for all projects (`src/node/orchestration/`, record `orchestrationMain`, chat "MAIN: all projects"). The board journal (`workflowTransitions`) is its only history: MAIN writes its intake, decision, dependency and delivery records there as typed side effects with deterministic ids, so a retried write is the same event. Checkpoints (`orchestrationCheckpoints/<scope>`, one for MAIN and one per project orchestrator) fold the journal deterministically: decisions with their sources (superseded ones stay, inactive), commitments, dependencies, permission references, accepted artifacts, pending callbacks, blockers, open chains and the next safe action. Each checkpoint stores the applied event count and a rolling digest; consolidation folds only unseen events, and a missing or damaged checkpoint is rebuilt from the journal to the same state. A tracker link (a dependency, a related task or a task needed by another) becomes a dependency record when both tasks have cards; a link whose other task arrives later is completed then, and a link across projects is also recorded in the other project's checkpoint. A checkpoint is context, not authority: it grants no permission and is no proof that an action happened. Team Memory stays authoritative for roles and skills, which the delegation hooks load on every turn.

Before an orchestrator turn starts (`turn-context.js`), its scope is consolidated and checked against its compaction threshold (`src/node/resource-policy/context-budget.js`): the number saved in the resource policy (`modelRouting.contextBudget.tokens`, per project under `projects[id]`), else half of the context window of the model that runs the turn, else 100,000 tokens. The window is the one the provider reported after an earlier run on the model (`modelContextWindows`) or the limit the model pool publishes; for a resource group the smallest known one counts. A new session starts with the checkpoint, mandatory parts first and older detail as linked one-line summaries; a resumed session above the threshold is replaced (the chat keeps the history) once it is at least half larger than a new one, also when the mandatory part alone is above the threshold; when the window cannot hold it, a fifth is enough. So a new session is never replaced again before it has grown. Its size is the larger of the chat text and what the provider reported after the last run of that session; the size of a new one is the larger of the mandatory part and what the provider reported at the start of the session. Both reports are kept in the chat metadata (`sessionSize`), because the task record expires. For MAIN the checkpoint that every turn repeats is added to the size of the new one, so the repeat is no growth. A large first prompt counts as part of the start size. The threshold stops nothing: a turn is refused only when its mandatory material cannot fit into the known window beside the answer. The provider decides while a window of the route or group is unknown or was last measured more than a day ago, because only a run measures it again. A card stopped that way keeps the size and the limit in `metadata.orchestratorBlock.context`; the board pass gives it its turn back when a route can run it and its window holds the turn or is unknown (`orchestration/context-hold.js`). This includes a stop that MAIN left undecided, and a recovery turn, whose stop keeps the recovery. A Team Memory document export that Google Drive answers with a 5xx status, or does not answer within 60 s per request (the body included), is retried twice (after 1 s and 3 s) before the run is refused, so a stalled export fails within about three minutes; the refusal names the transient failure, and the card waits in the admission queue for a few retries with a growing delay before it returns to the project orchestrator with that cause.

The tracker queue (`src/node/tracker-queue/`) turns row changes into logical events (`input-revision.js`): a settled input edit is a new revision (a requirement change, an owner response while a decision is open, or a priority change), configured existing statuses pause, resume or cancel, and another assignee is a reassignment. The queue's own writes and drafts are no events, edits coalesce, and each event has a key that is applied once. MAIN maps them onto the card (`main-intake.js`): a new revision replans an idle card past planning and clears audit sign-offs of the older revision, a running stage of the older revision is stopped and the card replanned (when the stop is not confirmed the stage runs on and its result is fenced at settle, `run.inputRevision`), and a row gets a result only for the revision it states now. An owner's scope amendment of a tracker card is written to the source row (`tracker-amendment.js`), only when the row still has the revision the preview showed and no edit is settling; it then arrives as a new revision on the same path.

### Workflow Kanban

The shared visibility preference defaults to Active and is saved through the UI state
store with a browser cache. Active keeps unfinished work and cards settled within 24 hours,
except settled cards belonging to archived projects. Last 24 hours and Last 7 days use inclusive
rolling windows from the recorded terminal transition; cards without a reliable settlement time
remain visible. Paused, blocked, waiting and reopened cards remain visible regardless of age,
and so do settled parents of unfinished cards.
Restoring a project restores its eligible cards. All reveals cards hidden by visibility within
the current project, goal and chat scope. Kanban counts and the graph use the same filtered
projection. Visibility never changes workflow state or intake eligibility and does not replace
chat Recent/Archive or tracker History.

One board component (`web/panels/WorkflowBoard/`) and one data source (`GET /api/workflow-board`, the board projection) serve two views in the existing tabs: the Global tab shows all projects, a project tab shows the same projection filtered by project. Facts are derived once per card in `src/iso/workflow-board-overview.js` and shared by the server and the web board: the routed model and stage role of the newest run, tokens over all runs with the sub-agents' share, routing refusals (failures, listed apart from waits), the project orchestrator session, and the admission queue. A card face shows its waiting reason (`capacity` with Agent Pool's cause such as `host_cpu` or `orchestrator_busy`, `dependency`, `human`), a refusal, the role, model, tokens, child cards and a link to its chat; the inspector adds the hierarchy (project orchestrator chat, parent, children), dependencies, queue place and the per-run passes. The board header shows the queue and the host load Agent Pool admission reads, refreshed with the board (no extra polling). Only work items are cards: runtime tasks and decomposition join barriers are internal records, not board cards. A join barrier never occupies a column, counts toward WIP or convergence fanout, or gets picked up by a drive; only the dependency engine, the join reuse lookup and the root cascade read it. The usage line splits a run's tokens into the main thread, sub-agents (only what Agent Pool reports as sub-agent work), helper calls (the CLI's background model) and consultations the run started, adds the per-model shares and the API-equivalent estimate, and keeps an unreported estimate unknown instead of 0; a card's recovery record lists its tasks but carries no usage of its own. The board header also shows the subscription quota window the CLI last reported (status, use, reset), or that it is unknown. The inspector lists a run's sub-agents and consultations as tree nodes and the card's evidence (commit, technical context, read-only check, audit, tracker row).

Improvement proposals (`src/node/improvement-proposals/`) live on one permanent card, `improvement-proposals`, in the decision column. The board's `gate()` refuses every operation on that card except a comment, for every principal including the daemon, the board passes skip it, and browser state writes cannot reach it. The items are the private state root `improvementProposals`: content with a revision, checkable sources, repeat count, state, tasks and history. The same finding in the same project adds a source instead of a second item. Recording, commenting and revising start no run. Only an owner request from the Portal page approves, defers, rejects or reopens, and always for the revision on screen; an approval first stores the reserved task id and then creates that one card in the target project, so a repeated request or a restart finds the same task. The outcome of the task comes back as `done` or `needs_review`; nothing restarts without a new approval. A finding recorded again after `done` stays done and is marked for the owner.

Running turns record through the `workflow_board` actions `list_proposals`, `record_proposal` and `revise_proposal` (`proposal-tool.js`), only while `agentPortal.improvementProposals.recording` is on (off by default). The caller comes from the hub's verified task binding and the task's recorded chat, never from arguments or the chat's `pendingTaskId`: MAIN works with every project, a project orchestrator with its own, everyone else is refused, and no action decides. A call is one synchronous state change that starts, wakes and queues nothing. While the setting is off, the hub's tool schema and the orchestrator prompt do not mention proposals. The counters come from the items' history and the private root `improvementProposalCalls` (the last 1000 agent calls: result, and how many runs, tasks, queue entries or wake events appeared during the call).

With `agentPortal.improvementProposals.trackerRows.enabled` (off by default) the card and each approved item also show as rows of the configured Google Sheets tracker (`tracker-rows.js`, `tracker-row-target.js`, `tracker-row-content.js`, `tracker-row-proposals.js`; [owner's guide](docs/improvement-proposals.md)). A timer of its own runs the passes, apart from the board passes and the tracker queue, so it also works while the queue is off and neither blocks an approval nor polls for tasks. The private root `improvementProposalRows` reserves a row durably before the first write; every attempt looks its Task ID up first, and a write is taken over once it is read back after the settle time. The Task IDs start with a reserved prefix (`tracker-queue/mirror-rows.js`) by which the queue skips the rows. The flow is one way: a cell a person changed stops the updates of its row and shows as a conflict on the card.

Owner controls (`src/node/owner-controls/`, `GET /api/workflow-board/card/controls`, `.../controls/preview`, `.../controls/apply`) are the same in both views: pause or resume a branch, cancel selected descendants, change priority, amend the scope of a card (of a tracker card through its source row), override the model of the next run, hand off to another worker of the stage and request an independent audit. Each action states why it is unavailable and previews the affected cards, current and proposed values, dependencies, the projects concerned and extra runs. A command passes the server-side permission gate, must name the card version it was made for and is applied once per command id; a stale, repeated or conflicting command is refused with the current state. Every command is a journal event with actor, time, reason, before and after values and outcome. A pause stops new work and asks Agent Pool to suspend the running stage at its next safe checkpoint (`suspend_task`: before the next tool call); a resume continues the suspended run in the same session, or withdraws a request not reached yet; every run a control stops or cancels is a journal event, so no checkpoint waits for its callback. A reply on a card or a blocked child's question with a running run is a live wake: Agent Pool `wake_task` adds it to the main agent's next allowed tool call, and the Portal consumes the return only after the task reports it delivered; a paused card gets no wake. A model override is a task override checked against the policy ceilings and used from the next run; the policy is not changed. A handoff of a running card pauses it, stops its stage and stays pending until Agent Pool reports the stopped tasks ended; then the scope, checkpoint (branch, revision, uncommitted changes) and evidence go to the one new owner and the card is queued again. An independent audit runs a distinct reviewer of the audit stage, read-only, on pinned artifact and scope revisions; until it approves the revisions the card has now, the card does not close and its waiting class is approval, and a change of scope or artifacts starts a recheck. The handoff and audit records are service-owned card metadata.

The board moves no card on an outcome. A finished worker or auditor run, a child card or a guard return is
delivered to the project orchestrator while the card stays in its column, and only the orchestrator or a
person moves it. An orchestrator turn on a card outside the orchestrate column is marked by
`metadata.orchestratorTurn`: it runs the orchestrate stage where the card rests, requests execution or audit
using the protocol recorded on that run, or moves the card with the `transition` action along a declared
edge. A running turn changes the lifecycle. An undecided turn, a repeated plan, a refused orchestrator route
or an exhausted automatic retry limit records a visible `guard` wait. The card stays in its stage.

The board pass audits liveness without a model (`auditBoardLiveness`). A card has stopped when it rests in an automatic
column longer than the column's stale age, and no run, queue entry, retry, person, prerequisite or child card proves
that it goes on. A queue entry proves nothing while the card has a blocker. That covers cards that never ran, waits for
a stopped card, a recovery past its due time and idle MAIN chains. A card that a person has to start or move on has not
stopped, nor has one that only waits for it. The audit judges each card once (`orchestration/stop-verdicts.js`): the set
of cards that can go on grows through the prerequisites until nothing changes, and the rest, circles included, has
stopped. The pass moves and starts nothing for a stop: it records reason and time once in `metadata.stoppedSince`, logs
a new stop once (for a waiting card also another stopped prerequisite or cause), and removes the record when the card
goes on or the board is stopped or in maintenance. The card view shows it as `stopped`, and the runtime snapshot names
it to MAIN and to the project's own orchestrator. The record of a recovery is no run. A dependency wait past 24 hours
returns to the orchestrator only when no prerequisite is proven to go on.

Cards whose files are held by a card that nothing continues have stopped too: the orchestrator of the holder gets one
return for all of them, with the cards, the files and the reasons, as soon as it can start, and decides.

A worker that ends while a pause a person asked for holds its card (`suspension.byPerson`), or that such a pause stops
at its checkpoint, uses up no automatic resume, recovery attempt or run of the run limit. A pause of the tracker row is
one of a person, and a person can take over the pause of an agent. A pause by an agent alone counts.

MAIN hears of its restart or update once by its result. One that gives none within the limit of its recorded phase plus
10 minutes, with no update helper running, is reported once as `stalled` with phase, times and evidence
(`change-results.js`), and its card gets one turn to decide. It has to stay past that time for 24 periodic checks of one
process in a row, about two minutes, so that after a sleep of the computer the change can go on or end first. A
publication step that needs longer to end itself after a long sleep is still reported as `stalled` before its result.
Nothing is repeated, and a later result is still delivered.

A parent card hears of a child once per outcome (`src/node/orchestration/child-outcomes.js`): the child closed with no
work open below it, stopped, or asks a person. A finished stage run of an open child is not reported. A failed run is
reported at once only when nothing restarts the child. An actionable intermediate return is routed as it is raised.

Orchestrators order cards themselves with `link_dependency`, `transition` and `decompose`. The board takes the run from
the verified task binding and decides in one place (`src/node/workflow-card-ordering.js`): MAIN orders the cards below its
global tasks in every project, a project orchestrator the cards of its own project. A move to the reject column ends a
superseded part that holds no work and that no open card waits for. An order restarts an undecided card
once; a second stop goes to the parent card and waits for new input. A root
convergence guard for depth, children or spend retains the entire wave, including children created after the original
breach. The run limit counts the runs of each card since its own last progress, gives the orchestrator one turn to
decide, and then holds that card and the cards below it. See [board
decisions and recovery](docs/autonomous-board-worktrees.md#who-decides-the-next-stage).

One exception is off by default and set per board: while an executor has open checklist items, the board resumes it
without an orchestrator turn and starts the independent audit when all are marked. See [automatic
continuation](docs/checklist-loop.md).

Card commits pass the /commit gate (`src/node/workflow-commit-gate.js`, `workflow-commit-review.js`,
`workflow-commit-policy.js`). An audit PASS never commits, and it clears the card's `needs_audit` flag and
its `needs_resume` flag unless the card's lease has expired. A passed audit left with blockers waits as a
`hold` that names them, not as a `run_error`; only a live `recovering` flag stays a run error. On a board
with a close stage the card waits for an explicit decision. The orchestrator or a person can use
`complete_card` with a reason. It records the current review's commits or a `no_commit` reason, without
invoking Git. The two explicit `commit_card` decisions remain supported. While the card waits, an unconsumed
actionable return wakes the orchestrator once, even when an escalation episode is recorded on the card: the
hold itself, a later audit result, or a completed execute or audit run on the card (keyed
`commit-wait-<runId>`). The orchestrator's own commit-decision turn does not wake it, so it cannot wake
itself. Directive runs request a stage with a final, standalone `NEXT_STAGE: execute` or `NEXT_STAGE: audit`
in the turn's answer. Tool runs use `request_stage` as described above. The auditor performs checks before
submitting the verdict. Committing is the explicit `commit_card` action (`POST
/api/workflow-board/cards/commit`), which stages only the reviewed manifest recorded on the card by
`commit_review`, never every changed path; other changes stay in the worktree and are reported as left
outside. A hold comes from an `awaitingHuman` marker for the card's current column, or from the card resting
in the publish column; a held card derives a `hold` waiting record, so escalation and re-engagement skip it;
the escalation backstop never retires a card whose audit PASSED. `reconcile_delivered` closes such delivered
work idempotently, verifying optional commit SHAs against the repo and the target branch, and never commits
or re-runs work. `commit_review` runs the forbidden-artifact check and the staged-file check over the reviewed
manifest and stores their results in the approval; a failing check makes the review not committable, and
`commit_card` refuses a commit whose approval lacks a passing check. The gate refuses forbidden paths (private
evidence, secrets, scratch), a target-branch mismatch, a missing check, an approval for another revision, drift
of the staged tree, base or file set, and a commit subject that is not conventional, is longer than 72
characters or repeats the card title. A manifest that lists a submodule commits the submodule's reviewed
content first, in its own repository, and then the parent records the new pin; a submodule change after the
review or the approval refuses the commit. A submodule path alone is listed only for a clean submodule whose
pin moves or for its removal, and a submodule without a checkout is refused. A refused commit leaves the index unchanged. The agent that implemented a card (an execute stage) may neither review nor commit it. The run
guard admits the orchestrator's `commit_review`, `commit_card` and `complete_card` only for the card its run
works on while the decision is open. A blocked attempt returns to the orchestrator. Result and proof markers
count only as lines that start with the marker (`WORKFLOW_RESULT:`, `COMPLETION_PROOF:`,
`RELEASE_AUTH_PACKET:`, in `src/node/workflow-run-markers.js`): the last `WORKFLOW_RESULT` line decides a
run, a quotation inside prose does not, and a run reads only its own final answer, never another turn of its
chat. A workflow worker (an execute or audit run, or a run on a card) refuses shell git commands that write
history. Claude Code and Codex runs carry that hook (Codex through its hook configuration, the same rules).
Agent Pool installs no pre-tool hook for the Kimi, OpenCode and Antigravity runners, so it refuses them for
the execute stage of a card before a process starts; their audit runs are not refused and are not covered by
a hook. The release probe lists untracked files one by one and refuses the same forbidden paths as the
commit gate.

## Three Operating Modes

```
node index.js                  # standalone (default)
node index.js --connect wss:// # client — joins a master node
node index.js --master         # master — orchestrates client nodes
```

| Mode | What it does | Status |
|------|-------------|--------|
| **Standalone** | Spawns local child MCP servers, serves web UI, provides stdio MCP to IDE | ✅ Production |
| **Client** | Connects to a master via WebSocket, registers its local tools | ✅ Implemented |
| **Master** | Aggregates tools from local children AND remote client nodes | ✅ Implemented |

```
IDE ──stdio──→ Portal (master)
                ├── local: project-graph, agent-pool
                ├──WSS──→ Client A (machine-1): browser-x, crypto
                └──WSS──→ Client B (cloud-vm): terminal-x, browser-x
```

## Web Dashboard

Built-in SPA with extensible section registry (`RouterRegistry` + `LayoutTree` from the public `symbiote-ui/layout` provider entrypoint):

| Section | Hash | Panel Components |
|---------|------|-----------------|
| Chats | `#dashboard` | agent-chat with the chat list |
| Agent Chat | `#agent-chat` | Full-screen agent chat with adapter/model selection |
| Action Board | `#action-board` | action-board with global agent-chat |
| Marketplace | `#marketplace` | MCP server management — install, remove, status |
| Topology | `#topology` | Network visualization of connected nodes |
| Tool Explorer | `#tool-explorer` | Per-server tool schema browser |
| Active Tasks | `#orchestration` | Running agent task monitor |
| Workflow Board | `#workflow-board` | workflow-board with the card inspector |
| Workflows | `#workflows` | Workflow discovery and execution |
| Pipelines | `#pipelines` | Multi-step pipeline orchestration |
| Resource Groups | `#resource-groups` | Agent group management |
| Skills | `#skills` | `.agent-portal` tree, open library, editor, metadata |
| Peer Review | `#peer-review` | Agent peer review interface |
| Explorer | `#explorer` | file-tree, active-context, code-viewer, ctx-panel |
| Changes | `#changes` | git-changes: uncommitted staged, unstaged and untracked files with a read-only diff view; on the Global tab grouped by project and repository |
| Graph | `#graph` | file-tree, dependency graph, graph flows |
| Follow | `#follow` | file-tree, graph, code-viewer, monitor |
| Analysis | `#analysis` | health-panel (code quality dashboard) |
| Live Monitor | `#monitor` | Live operations/event monitor |
| Runtime | `#runtime` | Runtime control and status |
| Settings | `#settings` | Portal configuration, Telegram token, model management |

Each section declares its scope in `web/router-registry.js`. The sidebar of a tab lists the sections of that tab's scope at the top: project sections in a project tab, the shared sections (Chats, Active Tasks, Workflow Board, Skills, Changes, Live Monitor) on the Global tab, where they cover all registered projects. The global tools (`group: GLOBAL_SECTION_GROUP`) sit in a collapsible group at the bottom of every tab and open on the Global tab. Every tab remembers its own route per section.

Additional panels registered but composed within sections:
- `ActiveContext` — live context tracking data
- `GraphFlows` — workflow and media-flow views for graph-backed project data
- `RuntimeControl` — local runtime controls and health, and the Workspaces view
- `SkillManager` / `SkillMetadata` — skill editing and metadata views
- `ChatList` — chat session management

New sections are registered via `registerSection()`. MCP servers can inject their own UI panels at runtime via `registerPanelType()`.

### UI Provider Boundary

Agent Portal is a product adapter over `symbiote-ui` and `symbiote-engine` provider contracts. Reusable graph, layout, theme, display, chat, list, tree, and browser UI primitives are consumed through narrow public `symbiote-ui` package exports such as the `symbiote-ui/ui/<group>` component groups, `symbiote-ui/ui/helpers`, `symbiote-ui/layout`, `symbiote-ui/graph`, `symbiote-ui/manifest`, `symbiote-ui/tokens/*`, `symbiote-ui/rules/*`, `symbiote-ui/schemas/*`, and `symbiote-ui/custom-elements.json`. Runtime execution contracts are consumed through `symbiote-engine`. Portal code must not deep-import provider implementation paths, and web modules do not load the `symbiote-ui/ui` umbrella.

Host-level product policy remains in `web/` and `src/`: route composition, project selection, adapter orchestration, API endpoints, persistence, and MCP proxying. Provider metadata is discoverable with `npx symbiote-ui discover`; `symbiote-engine` owns runtime graph execution and handler packs.

## Plugin Architecture

> [!NOTE]
> Plugin architecture is implemented: `PluginLoader` scans and initializes plugins, supports `{ init, destroy, onAlert }` interface. Telegram bot plugin is functional.

### Implemented Plugins

| Plugin | Path | Description |
|--------|------|-------------|
| **Telegram** | `src/node/plugins/telegram/` | Chat bot + alert notifications |
| Slack | `src/node/plugins/slack/` | Block Kit webhook alerts |
| GitHub | `src/node/plugins/github/` | Crash → GitHub Issue |
| Capabilities | `src/node/plugins/capabilities/` | Capability door on the MCP hub (granted capabilities only) |

### Gateway Layer

The Telegram integration also has a dedicated **Gateway** (`src/node/gateways/telegram.js`) that provides deeper integration than the plugin — it routes messages through the portal's adapter pool and manages conversation state.

## Quick Start

**Prerequisites:** Node.js >= 20.

```bash
git clone https://github.com/rnd-pro/mcp-agent-portal
cd mcp-agent-portal
npm install
```

Add to your IDE's MCP configuration:

```json
{
  "mcpServers": {
    "mcp-agent-portal": {
      "command": "node",
      "args": ["/path/to/mcp-agent-portal/index.js"]
    }
  }
}
```

### Configuration

Portal configuration is stored at `~/.agent-portal/agent-portal.json`:

```json
{
  "mcpServers": {
    "project-graph": {
      "command": "node",
      "args": ["/path/to/project-graph-mcp/src/network/server.js"]
    },
    "agent-pool": {
      "command": "node",
      "args": ["packages/agent-pool-mcp/index.js"]
    }
  },
  "projects": [],
  "activeProjectIds": [],
  "settings": {
    "telegramToken": "",
    "telegramChatId": ""
  },
  "providerModels": {}
}
```

The Project Graph server runs from the pinned `packages/project-graph-mcp` submodule by default; `"runtime": "npm"` in its `mcpServers` entry runs the configured command (`npx -y project-graph-mcp`, the npm release) instead. `AGENT_PORTAL_BUNDLED_SERVERS=1` (desktop harness, tests) runs every shipped server from its submodule and `=0` runs every configured command. The start-up log and `GET /api/health` name the runtime, its version and the pinned revision.

## MCP Ecosystem

Agent Portal manages the RND-PRO MCP ecosystem. The core workspace owns `project-graph-mcp`, `agent-pool-mcp`, and `.agent-portal`; optional servers are added through marketplace or local configuration.

| Server | Description | Status |
|--------|-------------|--------|
| [project-graph-mcp](https://npmjs.com/package/project-graph-mcp) | AST-based codebase analysis, navigation, documentation | ✅ Production |
| [agent-pool-mcp](https://npmjs.com/package/agent-pool-mcp) | Internal execution runtime for Agent Portal chat orchestration, resource groups, pipelines, scheduling, peer review, file tracking, and workflow discovery | ✅ Production |
| Optional marketplace MCP servers | Browser, terminal, SaaS, and domain tools configured per workspace | Configurable |

> [!IMPORTANT]
> Each child server runs as an independent process. The singleton backend manages their lifecycle — auto-start on boot, auto-restart on crash (exponential backoff: 1s → 2s → 4s → ... → 30s max), graceful shutdown on exit.
> `agent-pool-mcp` is an internal Agent Portal execution server. External MCP clients use Agent Portal chat orchestration tools such as `create_chat` and `resume_chat`; they do not discover or call `delegate_task` directly.

## HTTP API

### Core

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/instances` | GET | List all registered MCP servers with status, PID, tool count |
| `/api/project-info` | GET | Portal metadata (name, path, version) |
| `/api/server-status` | GET | Uptime, server count, monitor count |
| `/api/health` | GET | Health check for all child servers |
| `/api/mcp-call` | POST | Proxy an MCP call to a child server `{ serverName, method, params }` |
| `/api/stop` | POST | Graceful shutdown |
| `/api/restart` | POST | Restart portal (spawn-before-exit) |

### Marketplace

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/marketplace` | GET | List available MCP servers from registry |
| `/api/marketplace/install` | POST | Install a server from registry |
| `/api/marketplace/install-custom` | POST | Install a custom MCP server |
| `/api/marketplace/remove` | POST | Remove an installed server |

### Settings & Models

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/settings` | GET | Read portal settings |
| `/api/settings` | POST | Update portal settings |
| `/api/settings/models` | GET | Get configured provider models plus the live Codex catalog, capabilities, and discovery state |
| `/api/settings/models` | POST | Save provider model configuration |
| `/api/settings/models/refresh` | POST | Force and await independent provider catalog refreshes, returning partial errors when needed |
| `/api/settings/resource-policy` | GET | Resource policy document, revision, effective-route preview and editor catalog |
| `/api/settings/resource-policy` | POST | Save providers and the routing policy; 400 with every invalid entry, 409 on a stale revision |
| `/api/settings/resource-policy/preview` | POST | Effective route of every stage for a draft policy and a project, role and complexity |
| `/api/adapter/status` | GET | Adapter pool status |
| `/api/adapter/types` | GET | Available adapter types |
| `/api/adapter/run` | POST | Run a prompt through an adapter; waits for a free adapter and host capacity |

### Projects & Chats

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/projects/history` | GET | List all known projects |
| `/api/projects/open` | POST | Open/activate a project |
| `/api/projects/close` | POST | Close/deactivate a project |
| `/api/projects/remove` | POST | Remove a project from history |
| `/api/projects/update` | POST | Update project metadata; `teamMemoryKey` (the Team Memory workspace) only with the headers of the Portal page and from this machine, which stops plain requests but not forged headers |
| `/api/chats` | GET | List all chat sessions |
| `/api/chats` | POST | Create a new chat session |
| `/api/chats/get` | POST | Get a specific chat; pass `includeMessages:false` for metadata with `messageCount` only |
| `/api/chats/messages/page` | POST | Get a bounded chat message page with `offset`, `before`, and `limit` |
| `/api/chats/message` | POST | Append a message to a chat |
| `/api/chats/update` | POST | Update chat metadata |
| `/api/chats/delete` | POST | Delete a chat session |
| `/api/chats/session` | POST | Manage chat adapter sessions |

### State & Observability

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/state` | GET | Read from StateGraph `?path=projects.list` |
| `/api/workflow-board/card/wait` | GET | Wait until a card settles `?cardId=&timeoutMs=` (completion event, no polling) |
| `/api/workflow-board/cards/commit-review` | POST | Record the reviewed /commit of a card: manifest paths, conventional message, docs reason (same as the `commit_review` board action) |
| `/api/workflow-board/cards/commit` | POST | Explicitly commit a card worktree on its own branch using its stored /commit approval (the `commit_card` board action); no merge, the worktree is kept; never run by the release tail |
| `/api/workflow-board/cards/reconcile-delivered` | POST | Close already-delivered work as done, optionally recording verified commit SHAs; idempotent (the `reconcile_delivered` board action) |
| `/api/workflow-board/proposals` | GET | Items of the improvement proposals card, the recording setting and its counters `?since=<ms>`, the state of the tracker rows |
| `/api/workflow-board/proposals/approve` | POST | Owner approval `{items: [{id, revision}]}`: one task card per item |
| `/api/workflow-board/proposals/decide` | POST | Owner decision `{id, revision, decision}`: `defer`, `reject` or `reopen` |
| `/api/state/commit` | POST | Write to StateGraph, except private roots and `projects` |
| `/api/lint-file` | POST | Server-side ESLint for a file |
| `/api/flywheel/stats` | GET | MLOps flywheel statistics |
| `/api/cli/config` | GET/POST | CLI adapter configuration |

### Workspaces

Managed disposable workspaces under `<projectsRoot>/.agent-workspaces/` (`src/node/workspace-lifecycle/`, Runtime Control, Workspaces). Every action re-evaluates protection on the server; writes require a loopback client and a JSON body from the local page.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/workspaces` | GET | Registered entries with size, git state, protection decision and usage totals |
| `/api/workspaces/dry-run` | GET | What a reconcile pass would do, without changing anything |
| `/api/workspaces/settings` | GET/POST | The `workspaceLifecycle` setting: projects roots, overrides, retention days, disk limit and reconcile interval |
| `/api/workspaces/pin` | POST | Pin or unpin an entry `{ id, pinned }` |
| `/api/workspaces/worktrees` | POST | Create and register a git worktree under a configured projects root |
| `/api/workspaces/quarantine` | POST | Move a safe owned entry to `trash/` with a content digest `{ id }` |
| `/api/workspaces/restore` | POST | Restore a quarantined entry after verifying its digest `{ id }` |
| `/api/workspaces/reconcile` | POST | Run the reconcile pass used on task completion, startup and the periodic timer |

## Caller Identity

State-changing HTTP routes, the state WebSocket and MCP tools record the caller type (owner page, agent run, local tool, unidentified) through `src/node/server/caller-audit.js` and `caller-actions.js`, into the existing orchestration journal. Identity comes from the server only: the per-task secret resolves through `agent-identity-resolver.js`, the local tool token through `local-tool-token.js`, and page provenance through `network-auth.js` and `request-origin.js`. Refusals for agent runs are decided in `principal.js` (`callerRefusal`). Whether a run may stop a task is decided for every path in `task-stop-scope.js`. The boundary and its limits are described in `SECURITY.md`.

## Named MAIN Rights

`src/node/main-rights/rights.js` holds the fixed table of five rights and the settings allowlist. `main-rights-service.js` runs preview, one-use apply and undo, writes the journal rows through `recordCallerAction` and keeps the history in the `mainRights` state root; pending previews live in memory. Each right has one handler file that calls the existing function of the owner's path: `server/restart-backend.js` (shared with `POST /api/restart`), `runtime-continuity/desktop-update-controller.js` (one instance shared with the desktop routes, so two handovers cannot run), `setSettings`, `updateWorkItem` and `updateWorkflowColumn`. `rights-runtime.js` supplies these server functions, and tests replace them.

`src/node/proxy/main-rights-tools.js` exposes the `main_rights` orchestrator tool. It resolves the caller fresh through `verifiedToolContext(...).freshCaller` and checks the exact fields before a handler runs. What each right may change is described in `SECURITY.md`.

## WebSocket Channels

| Path | Protocol | Description |
|------|----------|-------------|
| `/mcp-ws` | MCP JSON-RPC | IDE stdio proxy endpoint. MCPMultiplexer handles `initialize`, `tools/list`, `tools/call` |
| `/ws/client` | Custom JSON | Remote client registration (master/client mode) |
| `/ws/chat` | Custom JSON | Real-time chat streaming for AgentChat UI |
| `/ws/state` | Custom JSON | StateGraph live sync for reactive UI |
| `/<server>/ws/monitor` | Custom JSON | Per-server live event stream (JSON-RPC broadcasts) |

## Project Structure

```
mcp-agent-portal/
├── bin/mcp-agent-portal.js           # CLI entry point + exit(2) respawn
├── index.js                          # Entry: IDE mode (proxy) or terminal mode (attached)
├── package.json
├── eslint.config.js
├── packages/                         # Git submodules
│   ├── project-graph-mcp/            # Codebase analysis MCP server
│   └── agent-pool-mcp/               # Agent orchestration MCP server
├── src/node/
│   ├── config-store.js               # Config read/write (projects, chats, settings)
│   ├── state-graph.js                # Reactive state graph with version tracking
│   ├── memory-store.js               # Persistent key-value memory for agents
│   ├── server/
│   │   ├── backend.js                # Backend entry point (spawned detached)
│   │   ├── backend-lifecycle.js      # ensureBackend, startStdioProxy, port file mgmt
│   │   ├── web-server.js             # HTTP server + upgrade dispatch + static files
│   │   ├── api-routes.js             # Declarative API route map (core)
│   │   ├── api-routes-projects.js    # Project & chat API routes
│   │   ├── context-injector.js       # Workspace rules sync (.cursorrules, etc.)
│   │   ├── lint-service.js           # ESLint integration
│   │   ├── local-gateway.js          # DNS-like service discovery (portal.local)
│   │   ├── marketplace-registry.js   # MCP server registry for marketplace
│   │   └── mdns.js                   # Bonjour/Avahi/mDNS announcements
│   ├── proxy/
│   │   ├── mcp-proxy.js              # MCPProxyManager (child lifecycle + WS channels)
│   │   ├── mcp-multiplexer.js        # Smart Gateway (meta-tools + tool routing)
│   │   └── tool-index.js             # ToolIndex (search, tags, server mapping)
│   ├── adapters/
│   │   ├── index.js                  # resolveAdapter() registry
│   │   ├── base.js                   # BaseAdapter interface
│   │   ├── antigravity.js            # Antigravity CLI adapter
│   │   ├── claude.js                 # Claude Code CLI adapter (stream-json)
│   │   ├── codex.js                  # OpenAI Codex CLI adapter (exec --json)
│   │   ├── opencode.js               # OpenCode CLI adapter
│   │   └── pool.js                   # AdapterPool (acquire/release)
│   ├── gateways/
│   │   └── telegram.js               # Telegram bot gateway (deep integration)
│   ├── plugins/
│   │   ├── plugin-loader.js          # Plugin discovery + lifecycle + alert dispatch
│   │   ├── telegram/index.js         # Telegram plugin (alerts)
│   │   ├── slack/index.js            # Slack webhook plugin
│   │   └── github/index.js           # GitHub Issues plugin
│   ├── mlops/
│   │   ├── flywheel.js               # Agent performance tracking
│   │   └── trajectory-compressor.js  # Token trajectory compression
│   └── discovery/
│       └── ws-client.js              # WebSocket client for --connect mode
├── web/                              # Frontend SPA
│   ├── app.js                        # Main app (routing, project switching)
│   ├── router-registry.js            # Extensible section/panel registry
│   ├── state-sync.js                 # Reactive state sync via WS
│   ├── common/
│   │   └── mcp-call.js               # Shared MCP call helper
│   ├── components/
│   │   ├── ProjectTabs/              # Multi-project tab bar
│   │   └── ...                       # code-block, canvas-graph, etc.
│   └── panels/                       # Product panel adapters and section surfaces
│       ├── ActionBoard/              # Dashboard action cards
│       ├── ActiveContext/            # Live context tracking
│       ├── ActiveTasks/              # Running agent tasks
│       ├── AgentChat/                # AI chat with adapter selection
│       ├── ChatList/                 # Chat session list
│       ├── GitChanges/               # Uncommitted Git changes and diffs
│       ├── GroupManager/             # Agent group management
│       ├── Marketplace/              # MCP server marketplace
│       ├── PeerReview/               # Agent peer review
│       ├── PipelineManager/          # Multi-step pipelines
│       ├── ProjectItem/              # Single project card
│       ├── ProjectList/              # Project list view
│       ├── SettingsPanel/            # Configuration UI
│       ├── SkillManager/             # Skill/workflow manager
│       ├── ToolExplorer/             # Tool schema browser
│       ├── Topology/                 # Network topology viz
│       └── WorkflowExplorer/         # Workflow discovery
├── test/
│   ├── unit/                         # node --test unit tests
│   └── integration/                  # node --test API tests
└── tmp/                              # Drafts (gitignored)
```

> [!TIP]
> **Colocated `.ctx`** — documentation files live next to their source (`parser.ctx` beside `parser.js`), not in a separate tree. This ensures agents see the `file ↔ docs` pairing immediately.

## Observability & Monitoring

### Implemented

1. **Process Lifecycle Tracking**: 
   `MCPProxyManager` spawns child servers and tracks PID, process state, crash count.

2. **Log Multiplexing & Live Telemetry**: 
   Stderr from all children is logged to portal console. JSON-RPC messages are broadcast to WebSocket monitors via `broadcastMonitor()`. The **Monitor** panel subscribes to this feed.

3. **Auto-Restart on Crash**: 
   Crashed children are respawned with exponential backoff (1s → 30s max). Crash counter resets after 10s of stable uptime.
   A child the backend started that is down at a request (a clean exit, a signal, a failed start or too many crashes) starts again at that request, so a caller's retry recovers; one stopped on purpose stays down. A request to a server without a process fails at once with `server_not_running`, naming the server and why.

4. **Error Notifications & Alerting**:
   Crash events trigger `pluginLoader.dispatchAlert()` → Telegram/Slack/GitHub.

5. **MLOps Flywheel**:
   `src/node/mlops/flywheel.js` tracks agent performance metrics. `trajectory-compressor.js` handles token trajectory compression for cost analysis.

6. **StateGraph**:
   `src/node/state-graph.js` provides a versioned, reactive state store with persistence. The web UI subscribes via `/ws/state` for live updates.

## Configuration Paths

| Path | Purpose |
|------|---------|
| `~/.agent-portal/agent-portal.json` | Main config: servers, projects, settings |
| `~/.local-gateway/backends/portal-<hash>.json` | Backend port file (singleton discovery) |
| `~/.local-gateway/gateway.json` | Local gateway routing table |
| `~/.agent-portal/memory.json` | Persistent agent memory (remember/recall) |

## Related Projects

- [project-graph-mcp](https://github.com/rnd-pro/project-graph-mcp) — AST-based codebase analysis for AI agents
- [agent-pool-mcp](https://github.com/rnd-pro/agent-pool-mcp) — Internal execution runtime used by Agent Portal orchestration
- [Symbiote.js](https://github.com/symbiotejs/symbiote.js) — Isomorphic Reactive Web Components framework
- [symbiote-ui](https://github.com/RND-PRO/symbiote-ui) — Provider UI, graph, layout, XR, theme, and WebMCP contracts
- [symbiote-engine](https://github.com/RND-PRO/symbiote-engine) — Runtime execution, CLI, registry, persistence, and handlers

## License

MIT © [RND-PRO.com](https://rnd-pro.com)

---

**Made with ❤️ by the RND-PRO team**
