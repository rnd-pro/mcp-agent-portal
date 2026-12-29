[![npm version](https://img.shields.io/npm/v/mcp-agent-portal)](https://www.npmjs.com/package/mcp-agent-portal)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org)

# mcp-agent-portal

**Unified MCP aggregator + AI agent runtime.** A single MCP server exposes Agent Portal orchestration tools and selected public child MCP tools. Internal execution servers such as `agent-pool-mcp` stay behind Agent Portal while the dashboard provides visual management, agent chat, and live monitoring.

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
 project  agent    browser        ← Child MCP servers
 -graph   -pool    -x-mcp           (stdio, auto-spawned)
```

> [!TIP]
> Add one entry to your MCP config and use Agent Portal as the orchestration gateway. Public child tools are discoverable through the gateway; Agent Pool is reserved for Agent Portal's own chat/task execution path.

## Current MCP Surface

Agent Portal is the public orchestration entrypoint. External MCP clients use
portal tools such as `create_chat`, `resume_chat`, `get_chat_task_result`,
`get_orchestrator_status`, and `get_development_map`; raw Agent Pool tools stay
internal to the portal runtime and are blocked from public discovery and
`call_tool`.

`get_development_map` returns the safe orchestration map used by the UI and
MCP responses: `subagentMap`, `activityMap`, `taskMap`, `toolMap`,
`latestTools`, usage totals, liveness, task-state errors, compatibility
`promptHints` strings, and structured `promptHintMap` suggestions. The latest
live MCP smoke for the symbiote-workspace backend exposed 51 public tools with
`get_development_map` present and raw Agent Pool tools absent.

### Singleton Architecture

Agent Portal runs as a **detached singleton backend** to prevent resource exhaustion when opening multiple IDE windows.

```
IDE Window 1 (~/project-a) ──stdio──┐      ┌───────────────────────┐
IDE Window 2 (~/project-b) ──stdio──┼─WS──▶│ Singleton Backend     │
IDE Window 3 (~/project-c) ──stdio──┘      │ (detached process)    │
                                            │                       │
                                            │ Dashboard Tabs:       │
                                            │  [project-a] [b] [c]  │
                                            └──┬────────┬───────────┘
                                               │        │
                                               ▼        ▼
                                           project-   agent-
                                           graph      pool
```

1. **First IDE window**: Spawns the detached backend process, then connects via WebSocket.
2. **Subsequent IDE windows**: Detect the backend via `~/.local-gateway/backends/` port files and connect via WebSocket.
3. **Zero-Zombie**: The backend outlives the IDE windows and manages all child processes in detached process groups. On shutdown, it cleans up all children automatically.

## Features

- **MCP Gateway** — unified Agent Portal tools plus selected public child tools from one MCP entry
- **Development Map** — orchestration responses include a bounded subagent map, task timings, latest tool usage with exact or estimated timing, runtime usage, task-state errors, and prompt hints
- **Web Dashboard** — extensible project and home sections for Agent Chat, Skills, Graph, Runtime, Settings, Marketplace, Topology, and workflow operations
- **Host controls** — select a configured resource group and independently adjust admission from 0 to 100%. Zero holds new work. Quiet (1–10%) allows at most one agent and one independent operation within capacity. Running work drains when the limit drops. Activate a group only after assigning a model to every role, including custom columns. Clearing the last profile leaves the role unbound. The next run in that role requires a new binding.
- **Monitoring** — arrange and resize widgets, choose the dashboard as the landing view, and follow linked activity in the live orchestration graph. Subscription usage and reset times reflect reported provider windows. Missing measurements remain unknown. Use Tab to reach a divider, arrow keys to resize and Home or End to reach the limits. The graph checks the selected operation again when you open Runtime.
- **Workflow board** — Active shows unfinished work of any age and cards settled within the last 24 hours. Last 24 hours and Last 7 days use inclusive rolling windows for settled cards. Active also hides settled cards from archived projects. Restore the project or choose All to see them again. Reopened, paused, blocked and waiting work stays visible, together with its parent cards. The visibility choice is saved with UI preferences and applies to Kanban and graph views within the current scope. Filtering leaves chat Recent/Archive and tracker History unchanged.
- **Internal Agent Runtime** — Agent Portal runs heterogeneous CLI adapters (Antigravity, Claude, Codex, OpenCode) behind portal-owned chat orchestration
- **Theme gallery** — browse the usable looks, switch with Go back, and optionally read extra looks from a local folder; see [docs/theme-gallery.md](docs/theme-gallery.md)
- **Plugin System** — external integrations (Telegram, Slack, GitHub) with alert dispatch
- **Distributed Mode** — master/client topology via WebSocket for multi-machine tool sharing
- **Auto-Restart** — crashed child processes respawn with exponential backoff
- **Workspace Auto-Discovery** — each IDE connection auto-registers its workspace as a project tab in the dashboard
- **Projects Root** — set the folder that holds your projects in Settings; the tab bar + button opens the system folder picker there and opens the chosen project as a tab
- **Local Gateway** — `portal.local` DNS-like service discovery for all projects

### Runtime identity

Runtime Control shows the running Portal and bundled Agent Pool versions and their full source
revisions. The same identities are available in `GET /api/health` and
`GET /api/runtime/continuity`. Unknown means the corresponding metadata could not be verified.
Candidate and previous builds are labeled separately from the running runtime, including after a
rollback. Configured external MCP servers are identified as external and do not inherit bundled
versions or revisions. Source checkouts report revisions from their own clean repositories.

## Quick Start

**Prerequisites:** Node.js >= 20.

Add to your IDE's MCP configuration:

```json
{
  "mcpServers": {
    "agent-portal": {
      "command": "npx",
      "args": ["-y", "mcp-agent-portal"]
    }
  }
}
```

That's it. On the next IDE restart the portal will download itself, spawn its child servers, and expose Agent Portal orchestration plus public child tools.

> [!TIP]
> The portal replaces individual MCP entries. `agent-pool-mcp` stays internal to Agent Portal; external clients use portal chat tools such as `create_chat` and `resume_chat`.

<details>
<summary>Where is my MCP config file?</summary>

| IDE | Config path |
|-----|------------|
| Antigravity | `~/.gemini/config/mcp_config.json` |
| Cursor | `.cursor/mcp.json` |
| Windsurf | `.windsurf/mcp.json` |
| Claude Code | Run: `claude mcp add agent-portal npx -y mcp-agent-portal` |

</details>

### CLI

```bash
npx mcp-agent-portal                  # Start MCP stdio server (IDE mode)
npx mcp-agent-portal config           # Generate MCP config for your IDE
npx mcp-agent-portal status           # Show servers, adapters, config
npx mcp-agent-portal help             # All commands
```

### Configuration

Optionally create `~/.agent-portal/agent-portal.json` to customize child servers and adapters:

```json
{
  "mode": "standalone",
  "mcpServers": {
    "project-graph": {
      "command": "npx",
      "args": ["-y", "project-graph-mcp"]
    },
    "agent-pool": {
      "command": "npx",
      "args": ["-y", "agent-pool-mcp"]
    }
  },
  "adapters": {
    "antigravity": { "type": "antigravity", "enabled": true, "maxInstances": 5 },
    "claude": { "type": "claude-code", "enabled": false, "maxInstances": 2 }
  }
}
```

### Anthropic-Compatible Gateway

Agent Portal can expose an Anthropic-compatible gateway endpoint at `/anthropic` for clients that explicitly point Anthropic-compatible traffic at the portal. This endpoint is independent from Agent Pool's `provider: "claude"` runner.

```json
{
  "anthropicGateway": {
    "enabled": true,
    "authToken": "local-token",
    "defaultModel": "deepseek-v4-flash",
    "plannerModel": "deepseek-v4-pro",
    "providers": {
      "deepseek": {
        "type": "anthropic-compatible",
        "baseUrl": "https://api.deepseek.com/anthropic",
        "apiKeyEnv": "DEEPSEEK_API_KEY",
        "models": ["deepseek-v4-flash", "deepseek-v4-pro"]
      }
    }
  }
}
```

Then set `DEEPSEEK_API_KEY` for clients that use this endpoint directly. Agent Pool's `provider: "claude"` runner keeps Claude Code on native Claude auth and does not inject `ANTHROPIC_BASE_URL` or `ANTHROPIC_AUTH_TOKEN`; its UI catalog exposes Claude Code aliases (`default`, `fable`, `opus`, `sonnet`, `haiku`) plus current pinned Claude IDs such as `claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5`, and `claude-haiku-5-5`; models disabled by `agentPortal.modelRouting.disabledModels` are left out. DeepSeek V4 lanes should use `provider: "opencode"` with models such as `deepseek/deepseek-v4-pro`.

### Public Demo Mode

Set `AGENT_PORTAL_DEMO_MODE=1` to serve Agent Portal against safe public data instead of private local workspaces. When `AGENT_PORTAL_PUBLIC_PROJECTS_ROOT` points at synchronized public repository snapshots, demo MCP `get_skeleton` responses expose allowlisted files plus import, export, line, and asset metadata. The graph view consumes that same skeleton through the shared `graph-model-v1` pipeline, so public demos can show real project structure without exposing secrets, ignored directories, or local machine paths.

### Operating Modes

```bash
npx mcp-agent-portal                       # standalone (default)
npx mcp-agent-portal --master              # master — aggregates remote clients
npx mcp-agent-portal --connect wss://...   # client — joins a master node
```

| Mode | What it does |
|------|-------------|
| **Standalone** | Spawns local child MCP servers, serves web UI, provides stdio MCP to IDE |
| **Client** | Connects to a master via WebSocket, registers its local tools |
| **Master** | Aggregates tools from local children AND remote client nodes |

## MCP Ecosystem

Agent Portal manages the RND-PRO MCP ecosystem. `project-graph-mcp`, `agent-pool-mcp`, and the shared team memory are part of the core local workspace; additional MCP servers are installed through the marketplace or local configuration. Public servers are discoverable through `discover_tools`; `agent-pool-mcp` is the internal execution runtime behind Agent Portal chat orchestration.

| Server | Description | Status |
|--------|-------------|--------|
| [project-graph-mcp](https://npmjs.com/package/project-graph-mcp) | AST-based codebase analysis, navigation, documentation | ✅ Production |
| [agent-pool-mcp](https://npmjs.com/package/agent-pool-mcp) | Internal execution runtime for Agent Portal chat orchestration, resource groups, pipelines, scheduling, and peer review | ✅ Production |
| Team memory | Shared skills, agents, and workflows (configured directory) | ✅ Production |
| Optional marketplace MCP servers | Browser, terminal, SaaS, and domain tools configured per workspace | Configurable |

### Local Development

```bash
git clone --recurse-submodules https://github.com/rnd-pro/mcp-agent-portal
cd mcp-agent-portal
npm install
npm run build
npm start
```

`npm run build` creates the production browser bundle in `dist/web`. Normal MCP/server starts use that bundle when it is present and fall back to `web/` when it is not. Use `npm run dev` for source-module development against `web/`, or set `AGENT_PORTAL_WEB_ROOT` to serve an explicit UI directory in container builds.

#### Isolated browser and history checks

In an isolated test or review profile, adapter imports and reads of `/api/adapter/types` or `/api/settings/models` use the local model catalog without starting provider CLIs. Model responses skip version and login probes and return `installed: null` for Claude Code and OpenCode. Settings shows that installation was not checked. An explicit model refresh can still start an enabled provider.

In an isolated test or review profile, `PORTAL_UI_CYCLE=1` switches live dashboard reads to one authenticated `/portal/mux` WebSocket per window. Board changes and project counts arrive together. Commands use HTTP with request IDs. Older chat pages and tool details load on demand. The public demo does not open this socket.

With that switch enabled, each window can keep the file trees of up to four open projects in memory. A return still requests the tree through Project Graph over HTTP. Portal checks access and compares the complete result with the window’s revision. An exact match needs only a confirmation. Quick Open, the file list and the graph wait for validation before showing retained data. Closing a project, losing access or changing its root clears its copy. With the switch off, the browser requests complete trees.

After a lost response the chat checks the original request ID. A direct adapter lookup reads the recorded outcome without launching the adapter, even when it has gone offline. If the outcome is unknown, check the chat before sending again. After switching off the journal, reload open windows before issuing new commands.

Unsent text and attachments stay in memory for each chat in its current panel. Reloading or closing the panel clears them. Scroll positions belong to the window. A reload can fetch older pages to restore the visible message. Layouts are shared and a new window waits for saved settings before writing its initial layout. Expired quota readings appear as unknown until the next report.

Leaving a board cancels its subscription. For up to 15 seconds the window can hold four detached board snapshots of up to 512 KiB each in memory. On return the server checks access and compares the current board and counts for that exact view. Only a match lets the client use its copy. A changed view receives a new snapshot. A disconnected live subscription still uses cursor replay.

After building, run `node --import ./test/setup/isolated-home.js --test test/unit/portal-mux.test.js test/unit/session-journal.test.js test/unit/workspace-view.test.js`. Isolated profiles skip startup model discovery through OpenCode and OpenRouter. Rejecting an approved LAN request revokes its session. Open a new page after obtaining a fresh approval.

Run `npm run browser:comparison` and `npm --prefix desktop run preflight` to check the local build without launching a client. Both print the same hashed entry for a matching build. The JavaScript target is Chrome 120. Verify WebKit behavior on the actual client.

The Marketplace installs and manages Playwright as an optional local tool. Identified agent runs cannot install, enable, disable or remove this managed browser. Select **Playwright** in Marketplace to provision the official Playwright 1.66.1 package and its matching Chromium build (revision 1260) under Agent Portal managed state. Fresh provisioning downloads pinned package archives directly from the official npm registry, verifies their integrity, and downloads Chromium through the pinned Playwright CLI; it does not depend on an npm cache, system browser, or project dependency. The installer stages the package, CLI, module entry point, Chromium executable, and manifest together, then validates the pair before activation. Activation keeps the prior validated directory until the replacement validates. A failed fresh install remains unavailable; a failed update restores the previous healthy pair. If cleanup of an older backup or abandoned staging directory fails after replacement validation, provisioning reports the validated active pair and a sanitized warning. Healthy installations retain their enable or disable control while that warning is shown, and display a separate localized **Retry provisioning** control. Retrying provisioning validates the active pair before cleaning generated staging and backup directories; leases prevent cleanup during an active browser operation. Marketplace health repeats a backup warning while recovery files remain, including after reload. Removal writes a recovery marker and deletes the active pair first. If backup deletion then fails, removal still reports the active pair removed with a warning; the marker prevents a later operation from restoring that data and lets recovery retry cleanup. Marketplace keeps a retry-removal action only while the removal marker remains, including after reload. Operator enablement is stored separately from the package manifest and replaced atomically; malformed or unreadable settings disable launch and stop automatic restoration. For a settings error, Marketplace offers explicit **Enable** only when the installed package and Chromium executable validate; otherwise it keeps confirmed removal available and does not offer an ineffective provisioning retry. The managed-browser card has a distinct localized **Remove managed browser** action; its confirmation runs before the guarded removal request. Recovery applies the latest explicit enable or disable decision. Cleanup warnings are localized in Marketplace. Network or installer silence for two minutes aborts the incomplete attempt and leaves it safe to retry. Health reports missing, unreadable, redirected, or out-of-boundary package entries and missing or non-executable browser files as incomplete. Sanitized Marketplace health is returned by `GET /api/marketplace` under `managed.playwright`; install and retry use `POST /api/marketplace/install` with `{ "name": "playwright" }`; enable, disable, and removal use `POST /api/marketplace/playwright` with `{ "action": "enable" | "disable" | "remove" }`.

`src/node/browser/managed-playwright.js` exports the runtime contract: `managedPlaywrightStatus()` reports platform, architecture, support, managed-file presence, validated installation readiness, enablement, availability, Playwright version, Chromium revision, managed browser paths, and actionable recovery; `resolveManagedPlaywright()` fails closed unless the package and browser are healthy and enabled, then returns the pinned version and revision, immutable `launchInputs`, and a `launch()` method that accepts only `headless` and `timeout` options while forcing the managed executable and Chromium sandbox. An incomplete or outdated managed installation remains visible in Marketplace for provisioning retry or confirmed removal. Provisioning and removal refuse while a resolver-launched browser holds a shared managed-state lease. The manifest is stored beside the package and browser, so interrupted activation can recover a validated prior pair. Managed files are stored under the user-specific Agent Portal state directory and only those files are removed.

The supported runtime is Node.js 22, 24, or 26. Supported platforms are macOS 14+ on x64/arm64, Windows 11 or Windows Server 2019+ on x64, and Debian 12/13 or Ubuntu 22.04/24.04/26.04 on x64/arm64. Health validates package metadata, the module entry point, CLI file, and browser executable permissions. Browser readiness requires the pinned Chromium revision's expected platform-specific executable path to resolve within managed storage; links that redirect the executable elsewhere fail validation. Linux system libraries remain host requirements; the integration does not install or change operating-system packages, and a successful health check does not prove a clean-host browser launch. Isolated clean-state installation of pinned `playwright@1.66.1` and Chromium revision `1260`, health validation, sandboxed headless browser launch, role-gated MCP inspection and in-use removal refusal, targeted browser regression (`test/browser/marketplace-modes.test.js`), cold restart, disable, and removal are verified on macOS arm64 (Node.js 26), while the full browser test suite, macOS x64, and clean-host installation and launch on Windows 11/Server x64 and Debian/Ubuntu x64/arm64 (including Linux host libraries) remain unverified.

For an isolated Safari comparison, use `npm run browser:comparison -- --browser=safari --mode=fallback` and open the printed loopback URL in a private window. Keep the page visible and save the JSON report. Repeat with `--mode=mux` at the same viewport. Each invocation starts a temporary server with two synthetic projects, warms both boards, measures 30 tab switches and observes 60 seconds of idle time. After the idle interval, mux closes its socket once and checks for a fresh board publication, the original card and a single replacement connection. Compare the reported CSS viewport and display scale across runs. Discard runs with visibility changes or resizing during measurement. HTTP transfer sizes and incoming WebSocket payload bytes use different accounting. The server stops on completion or timeout. Safari remote automation is optional.

Use `npm run build -- --comparison` before the comparison to identify project switches that request an explorer skeleton. A regular build leaves the caller unidentified. Each report groups incoming messages by view and kind in `ws` as pairs of message count and payload bytes. The `wsReceivedFrames` field counts browser message events. The report also records MCP calls, subscription changes and inserted board nodes. After idle, the fixture changes a hidden card once and then in a burst, checking the final title and publication count on each return. Run `npm run build` to restore the ordinary bundle.

For Tauri, follow the [desktop isolation and WKWebView instructions](desktop/README.md#compare-rendering-in-a-disposable-tauri-window). The comparison page measures rendering. Check the supervised backend and its data paths separately.

New journal segments and a rollback copy of each chat stay in the isolated profile. For an offline parity check with the writer stopped, run `node scripts/rebuild-session-journals.js <isolated-chat-directory>` inside the same isolated environment. To switch back, stop the server, unset the flag, restart this build against the same profile and reload the windows. Pending journal writes are recovered before the earlier read path resumes. Check pending commands by request ID before starting more work.

Initialize the product submodules:

```bash
git submodule update --init packages/agent-pool-mcp packages/project-graph-mcp
```

### Agent Portal Skills (team memory)

Agent Portal reads shared skills, agents, contexts, and workflows from **team memory**: a single clone of the private skills remote, kept once on your machine as a visible directory.

Clone it once, then point Agent Portal at it. There is **no** per-project `.agent-portal` directory, **no** symlink, and **no** git submodule.

```bash
# once, in a visible location (e.g. one directory level above your projects)
git clone <private-agent-portal-skills-remote> team-memory
```

Then set the **Team Memory Root** to that clone, either in the Agent Portal Settings panel (`agentPortal.teamMemoryRoot`) or via the `AGENT_PORTAL_MEMORY_ROOT` environment override. Agent Portal uses the resolved path directly as the content directory; until it is configured, the dashboard shows a "configure team memory" state.

Edits, commits, and pushes happen once in that shared clone — there is no per-project pointer to bump. See the team-memory `README.md` for the layout.

When Team Memory lives in Google Docs, set `agentPortal.teamMemory.entryPoint` to the entry point document (its URL or id) instead. Agent Portal reads these documents through the [Google Workspace](docs/google-workspace.md) integration's identity, within the agents' Drive permission. At every intake, including a resumed session, a stage or model change, a compacted or recovered orchestrator session and a changed document, it rebuilds the run's context from Team Memory and the current policy, never from the conversation:

- the role prompt with the bodies of its skills;
- the team instructions, which are the global role (`teamMemory.globalRole`, from the Git checkout), the always-on contexts and `teamMemory.runInstructions`;
- a run context with the project context and focus, permissions, task, acceptance criteria and mandatory skills. The project's own context has its own budget (`teamMemory.maxProjectChars`, 40,000 characters by default); a longer one is delivered by section, permissions first, with a link to the rest;
- for orchestrators, the descriptions and links of the optional skills and workflows that the project's workspace entry, the active contexts or the role text name.

The activation rules come from the metadata catalog (`teamMemory.metadataCatalog`). Documents are cached by revision. A run whose mandatory context cannot be resolved is parked with the reason, and the run records its role, revisions, skills and preparation cost. Resource groups named in agent definitions are not used; the provider and model of a run come from Agent Pool's routing policy (see [Providers and model routing](ARCHITECTURE.md#providers-and-model-routing)).

When no local Team Memory root is configured, Resource Groups loads agent cards from the cloud metadata catalog. If the catalog lists no agents, Portal reads the agent definitions linked from the entry document. Drag a card to a role column or back to the unassigned list. Each group keeps its own column assignments in the local `resource-groups.json` file. Changing tabs restores that group's assignments. These edits leave Google Docs unchanged.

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
