# Agent Portal desktop harness

A Tauri app that runs Agent Portal (with Agent Pool inside it) as a supervised local backend and shows its web UI.

## What it does

- Starts `node <portal>/index.js --web` on a free local port and opens the UI once `/api/health` answers.
- Restarts the backend with backoff when it exits or stops answering; after 5 crashes in 2 minutes it stops trying and shows the error. Harness > Restart Backend (Cmd+Shift+R) starts it again; Harness > Backend Status (Cmd+Shift+S) shows the state, log file and process.
- Stops the backend's whole process group on quit. The backend also stops itself when the app is gone, even after a force quit (`PORTAL_PARENT_PID`). MCP servers run in their own process groups; a backend records them in its state folder (`mcp-servers/`), and the next backend stops the ones a crashed backend left running.
- Gives this installation its own Claude Code, Codex and Kimi homes (`AGENT_POOL_PROFILE_DIR`), so its sessions, settings and sign-ins never mix with your terminal CLIs or another installation. Credentials are not copied: sign Claude Code in once for the profile with the command the status page shows (`CLAUDE_CONFIG_DIR=... claude`, then `/login`).
- Keeps its own portal state, so it runs beside a terminal or IDE portal without either one touching the other's board, chats or agents:
  - App-owned, in `~/Library/Application Support/com.rnd-pro.agent-portal/portal-state` (`PORTAL_STATE_DIR`): the state snapshot and WAL, chats, the workflow board, the `projects/` folder, the Agent Pool slot ledger and task secrets, rate-limit cooldowns, resource group rotation, the MCP server registry, global memory, the tracker queue journal, and the Google Workspace client id, account and request counts (`google-workspace/`; the client secret and refresh token are in the macOS Keychain).
  - Shared, in `~/.agent-portal`: the settings file `agent-portal.json` (MCP servers, plugins, `teamMemoryRoot`, provider models), `resource-groups.json`, team rules (`context/team/`) and the watcher plugin leases (`plugin-leases/`). There is one copy of the settings: the app reads it live, and every settings write from either portal re-reads the file under a lock and changes only its own entries, so neither portal drops the other's change.
  - The app stays out of `portal.local` and the backend port file in `~/.local-gateway` (`PORTAL_LOCAL_GATEWAY=off`), so IDE clients keep finding their own backend.
- Runs the `agent-pool` and `project-graph` MCP servers from this checkout's `packages/` submodules instead of the commands in the shared portal config (usually `npx -y <package>`, the npm release), so the app uses the pinned versions (`AGENT_PORTAL_BUNDLED_SERVERS=1`).
- Preselects Claude Code as the provider for new chats (`AGENT_PORTAL_DEFAULT_PROVIDER=claude`; the web portal keeps its own order when the variable is unset).
- Adds no watcher or notification system of its own: board notifications appear in the portal UI's notification widget and alerts go through the portal's notification plugins. A plugin that watches something (the Telegram bot, the [tracker queue](../docs/tracker-queue.md)) runs in only one backend when the app and a terminal portal share the settings file; the other takes over when that backend stops. A tracker queue reading a Google Sheet should run in the app that holds the [Google Workspace](../docs/google-workspace.md) sign-in: set its `onlyInstallation` to the app's installation id.
- Finds Node and the agent CLIs through your login shell PATH, as a terminal would (a macOS app does not inherit it).

## Build and run on macOS

Requirements: Xcode Command Line Tools, Rust (`rustup`), Node 20+.

```bash
cd agent-portal
git submodule update --init packages/agent-pool-mcp packages/project-graph-mcp packages/symbiote-ui packages/symbiote-engine
npm install
# symbiote-ui and symbiote-engine are imported by name but not installed by package.json; link them before the web build:
ln -sfn ../packages/symbiote-ui node_modules/symbiote-ui
ln -sfn ../packages/symbiote-engine node_modules/symbiote-engine
npm run build
(cd packages/agent-pool-mcp && npm ci)
(cd packages/project-graph-mcp && npm ci)

cd desktop
npm install
npm run dev        # development window
npm run build      # src-tauri/target/release/bundle/macos/Agent Portal.app and a .dmg
```

A development or locally built app runs the Agent Portal checkout it was built from. To use another checkout, a project folder or a fixed port, set them in `~/Library/Application Support/com.rnd-pro.agent-portal/harness.json` or in the environment:

- `portalDir` / `HARNESS_PORTAL_DIR`: the Agent Portal checkout.
- `projectRoot` / `HARNESS_PROJECT_ROOT`: the folder the backend starts in and its MCP servers index (default: `~/Projects`, or home when that folder does not exist).
- `node` / `HARNESS_NODE`: the Node binary.
- `port` / `HARNESS_PORT`: a fixed port (default: a free one).
- `profileDir` / `HARNESS_PROFILE_DIR`: the installation profile (default: the app data folder).
- `stateDir` / `HARNESS_STATE_DIR`: the portal state folder (default: `portal-state` in the app data folder).
- `isolateCliHomes` / `HARNESS_ISOLATE_CLI_HOMES=0`: use your own CLI homes instead.

The backend log is in `~/Library/Logs/com.rnd-pro.agent-portal/portal.log`.

## Smoke test

1. Launch the app: the status page shows `starting`, then the portal UI opens.
2. Harness > Backend Status shows `ready`, the port and the process id.
3. `kill -9 <pid>` in a terminal: the status goes to `restarting`, then `ready` with a new process id and Restarts 1.
4. Quit the app (Cmd+Q): `curl http://127.0.0.1:<port>/api/health` fails and `ps` shows no `index.js --web`.
5. Sign Claude Code in for the profile, then start a new chat: the provider is preselected as `claude`; send a message and check the reply.

## Tests

`cd src-tauri && cargo test --lib` runs the supervisor tests (start and stop, crash restarts and giving up, a missing program) against a stand-in backend; they need `node` on PATH.
