# Agent Portal desktop app

A Tauri app that runs Agent Portal (with Agent Pool inside it) as a supervised local backend and shows its web UI.

The generic shell is the `symbiote-desktop` plugin from [symbiote-ui](https://github.com/rnd-pro/symbiote-ui) (`docs/desktop.md`): it supervises the backend, finds programs in the login shell PATH or in the runtime the bundle carries, and stops the backend when the app exits. `src-tauri/src/settings.rs` holds what is specific to Agent Portal: where the portal, Node.js, the project root and the profile are, and the backend environment. The backend keeps the plugin's service contract: with `SYMBIOTE_DESKTOP_PARENT_PID` set it runs in web mode, prints `{"url": ...}` as its only stdout line and stops itself when the app is gone (`src/node/server/desktop-service.js`).

Why a supervised Node.js backend: the backend, Agent Pool, Project Graph and the agent CLI adapters are Node.js, and the same backend serves the terminal and IDE portal. Rewriting them in Rust would fork that code, and Node.js cannot be embedded in the Tauri process. The app instead carries its own Node.js and portal copy, so it does not depend on a checkout or a Node.js install.

## What it does

- Starts `node <portal>/index.js --web`; the backend picks a free local port and reports it, and the UI opens once `/api/health` answers.
- Restarts the backend when it exits or its health check fails 3 times in a row (every 5 s); after 5 restarts in 2 minutes it stops trying, shows the error and a macOS notification, and leaves `runtime-continuity/supervisor-failure.json` in the state directory, from which the next healthy backend tells MAIN. Harness > Restart Backend (Cmd+Shift+R) lets the backend stop its running tasks at a checkpoint and then replaces it, and the tasks resume; Harness > Force Restart Backend replaces it at once, also when it has failed or does not answer; Harness > Backend Status (Cmd+Shift+S) shows the state, address, process, log file and Claude sign-in command.
- Stops the backend's whole process group on quit (SIGTERM, then SIGKILL after 3 s), so the agent CLIs it runs stop too. The backend also stops itself when the app is gone, even after a force quit (`SYMBIOTE_DESKTOP_PARENT_PID`). MCP servers run in their own process groups; a backend records them in its state folder (`mcp-servers/`) and stops them on exit, and the next backend stops the ones a crashed backend left running.
- Gives this installation its own Claude Code, Codex and Kimi homes (`AGENT_POOL_PROFILE_DIR`), so its sessions, settings and sign-ins never mix with your terminal CLIs or another installation. Credentials are not copied: sign Claude Code in once for the profile with the command the status page shows (`CLAUDE_CONFIG_DIR=... claude`, then `/login`).
- Keeps its own portal state, so it runs beside a terminal or IDE portal without either one touching the other's board, chats or agents:
  - App-owned, in `~/Library/Application Support/com.rnd-pro.agent-portal/portal-state` (`PORTAL_STATE_DIR`): the state snapshot and WAL, chats, the workflow board, the `projects/` folder, the Agent Pool slot ledger and task secrets, rate-limit cooldowns, resource group rotation, the MCP server registry, global memory, the tracker queue journal, and the Google Workspace client id, account and request counts (`google-workspace/`; the client secret and refresh token are in the macOS Keychain).
  - Shared, in `~/.agent-portal`: the settings file `agent-portal.json` (MCP servers, plugins, `teamMemoryRoot`, provider models), `resource-groups.json`, team rules (`context/team/`) and the watcher plugin leases (`plugin-leases/`). There is one copy of the settings: the app reads it live, and every settings write from either portal re-reads the file under a lock and changes only its own entries, so neither portal drops the other's change.
  - On each start or restart, Tauri sets `PORTAL_BACKEND=1` for the supervised server. The server claims ownership of its state directory and stops writing if it detects a newer live owner. It removes the flag before launching MCP servers.
  - The app stays out of `portal.local` and the backend port file in `~/.local-gateway` (`PORTAL_LOCAL_GATEWAY=off`), so IDE clients keep finding their own backend.
- Runs the `agent-pool` and `project-graph` MCP servers from this checkout's `packages/` submodules instead of the commands in the shared portal config (usually `npx -y <package>`, the npm release), so the app uses the pinned versions (`AGENT_PORTAL_BUNDLED_SERVERS=1`).
- Preselects Claude Code as the provider for new chats (`AGENT_PORTAL_DEFAULT_PROVIDER=claude`; the web portal keeps its own order when the variable is unset).
- Adds no watcher or notification system of its own: board notifications appear in the portal UI's notification widget and alerts go through the portal's notification plugins. A plugin that watches something (the Telegram bot, the [tracker queue](../docs/tracker-queue.md)) runs in only one backend when the app and a terminal portal share the settings file; the other takes over when that backend stops. A tracker queue reading a Google Sheet should run in the app that holds the [Google Workspace](../docs/google-workspace.md) sign-in: set its `onlyInstallation` to the app's installation id.
- Runs the Node.js and Agent Portal copy in the app bundle (`Contents/Resources/runtime/`). The agent CLIs are found through your login shell PATH, as a terminal would (a macOS app does not inherit it), and in `~/.local/bin`; the bundled Node.js is at the end of that PATH for CLIs that need one.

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
npm run dev        # development window, runs this checkout with the login shell's Node.js
npm run build      # src-tauri/target/release/bundle/macos/Agent Portal.app and a .dmg
```

`npm run build` first runs `scripts/stage-portal.mjs` (also `npm run stage`): it copies the backend, the web build, the production `node_modules`, the `packages/` it runs and the Node.js binary that runs the script (or `--node <path>`) into `src-tauri/runtime/`, which is git-ignored and bundled as the app's resources (`src-tauri/tauri.bundle.conf.json`). The bundle is for the build machine's architecture and carries that Node.js version. `npm run dev` and `cargo test` do not need the staged runtime.

The app checks the handover runtime, `HARNESS_PORTAL_DIR`, `portalDir`, then the bundled runtime, in that order. Only debug builds fall back to the build checkout. Release builds require a bundled or explicitly configured runtime. To use another checkout, Node.js, project folder or a fixed port, set them in `~/Library/Application Support/com.rnd-pro.agent-portal/harness.json` or in the environment:

- `portalDir` / `HARNESS_PORTAL_DIR`: an Agent Portal checkout to run instead.
- `projectRoot` / `HARNESS_PROJECT_ROOT`: the folder the backend starts in and its MCP servers index (default: `~/Projects`, or home when that folder does not exist).
- `node` / `HARNESS_NODE`: the Node.js binary (default: the bundled one, then the login shell's).
- `port` / `HARNESS_PORT`: a fixed port (default: a free one the backend picks).
- `profileDir` / `HARNESS_PROFILE_DIR`: the installation profile (default: the app data folder).
- `stateDir` / `HARNESS_STATE_DIR`: the portal state folder (default: `portal-state` in the app data folder).
- `configPath`: an optional absolute path to an existing readable Portal settings file. The harness
  passes it as `PORTAL_CONFIG_PATH` on start, restart and automatic recovery. When omitted, the backend uses its usual
  `PORTAL_CONFIG_PATH` environment value or `~/.agent-portal/agent-portal.json`. An invalid explicit
  path or invalid JSON prevents launch. On first launch with an explicit file, Portal imports project
  identities and selection but leaves connection and CLI settings in that file.
- `isolateCliHomes` / `HARNESS_ISOLATE_CLI_HOMES=0`: use your own CLI homes instead.

The backend log is in `~/Library/Logs/com.rnd-pro.agent-portal/portal.log`. The app adds lines with the time
(UTC) and the reason when a backend ended or stopped answering, when a new start failed and when it gives up.

## Check a development build without launching it

From the checkout root, run `npm run build` and then `npm --prefix desktop run preflight`. The latter reads the desktop entries, local CLI packages, tool paths and web manifest. It checks that the HTML references the hashed entry, the manifest lists all chunks and the files have the recorded sizes. Compare the printed entry with the build served to the browser. Rebuild after source changes. Only a run in WebKit can confirm compatibility.

For a separate offline compiler check, use `cargo check --manifest-path desktop/src-tauri/Cargo.toml --locked --offline` with a populated Cargo cache. If the linker rejects an architecture in the default SDK, export `SDKROOT` pointing to a compatible installed SDK. With the standalone Command Line Tools, `export SDKROOT="$(xcode-select -p)/SDKs/MacOSX.sdk"` can select a different SDK from `xcrun --show-sdk-path`.

### Compare rendering in a disposable Tauri window

The `portal-comparison` example uses the locked Tauri runtime and a nonpersistent WKWebView. It opens a single window for the loopback fixture, skips the desktop supervisor and settings, and blocks popups, downloads and navigation to other origins.

From the checkout root, build the example before starting the timed fixture.

```sh
cargo build --manifest-path desktop/src-tauri/Cargo.toml --example portal-comparison --locked --offline
npm run browser:comparison -- --browser=tauri --mode=fallback
```

In another terminal at the checkout root, set `url` to the quoted address printed by the fixture. Use a fresh temporary home for each run. If Cargo uses a custom target directory, adjust the executable path.

```sh
home_dir=$(mktemp -d) && mkdir "$home_dir/tmp" &&
env -i HOME="$home_dir" CFFIXED_USER_HOME="$home_dir" TMPDIR="$home_dir/tmp/" \
  PATH=/usr/bin:/bin LANG=en_US.UTF-8 \
  desktop/src-tauri/target/debug/examples/portal-comparison "$url" 1280 760
```

Keep the window visible until the report loads and the window closes. The executable prints the URL-encoded JSON after `PORTAL_COMPARISON=` and exits with a nonzero status on a failed measurement. Remove the temporary home after the process exits. The optional dimensions are in logical pixels. Match the report's `viewport` and `scale` because window chrome can change the usable height. Repeat with `--mode=mux` at the same dimensions. Check the supervised backend separately as described below.

### Disposable environment

Use a fresh macOS account or VM with no sign-ins, plugins, credentials or existing app data. Changing `HOME` isolates shared Portal settings, but native `harness.json`, logs and WKWebView storage can still use the account profile. Verify them separately. Keep only loopback networking available during the session because the supervised backend can query provider catalogs on startup. Skip the sign-in smoke test below.

From that account's checkout, the following example checks only the backend environment and build. Use a fresh directory per run and remove it after the session. Set `PORTAL_UI_CYCLE=0` for fallback or `1` for mux and the journal.

```bash
run=$(mktemp -d) || exit 1
mkdir "$run/home" "$run/project" "$run/state" "$run/profile"
env -i PATH="$PATH" SDKROOT="${SDKROOT:-$(xcrun --show-sdk-path)}" \
  CARGO_HOME="$HOME/.cargo" RUSTUP_HOME="$HOME/.rustup" CARGO_NET_OFFLINE=true \
  TEST_ISOLATION_ROOT="$run" HOME="$run/home" HARNESS_PROJECT_ROOT="$run/project" \
  HARNESS_STATE_DIR="$run/state" HARNESS_PROFILE_DIR="$run/profile" \
  HARNESS_NODE="$(node -p 'process.execPath')" HARNESS_PORTAL_DIR="$PWD" \
  HARNESS_ISOLATE_CLI_HOMES=1 PORTAL_SECRET_STORE=file PORTAL_UI_CYCLE=0 \
  npm --prefix desktop run preflight -- --isolated
```

After checking native isolation, replace the final line of the `env` command with `npm --prefix desktop run dev`. Check the supervised backend through **Harness > Backend Status**.

## Smoke test

1. Launch the app: the status page shows `starting`, then the portal UI opens.
2. Harness > Backend Status shows `running`, the address and the process id.
3. `kill -9 <pid>` in a terminal: the status goes to `restarting`, then `running` with a new process id and Restarts 1, and the portal page reopens at the new address.
4. Quit the app (Cmd+Q): `curl http://127.0.0.1:<port>/api/health` fails and `ps` shows no `index.js --web`.
5. Sign Claude Code in for the profile, then start a new chat: the provider is preselected as `claude`; send a message and check the reply.

## Tests

The supervisor is tested in symbiote-ui (`cargo test` in `crates/symbiote-desktop`); the backend side of the contract in `test/unit/desktop-service.test.js`.

## macOS desktop candidates

### Development prereleases on GitHub

MAIN's `update` installs an offered signed candidate. For an authorized Development release,
set `publishIfMissing: true` in the preview to publish the audited and tested commit first if
needed. See [Automatic publication](RECOVERY.md#automatic-publication). The steps below cover
manual publication. Neither path can make a normal release.

Protect the default branch and `release/development` against deletion and forced pushes, and
restrict changes to the workflows and release settings. The default branch takes changes by pull
request only. `release/development` must take a fast-forward push to an audited commit of the default
branch, so it needs a rule of its own without the pull request requirement. Enable immutable
releases, restrict `development-review` to `release/development` and `development-publication` to the
default branch, and restrict who can change environment variables. A required reviewer in either
environment makes every run wait for a person, also an automatic one.

Before enabling publication, make the publisher the **only writer** for
Development tags, drafts, assets and releases. Restrict tag creation and updates
and remove competing write access from users, apps, tokens and other workflows.
If you cannot enforce this, leave publication disabled. Actions serializes these
runs, but GitHub checks and publishes a draft in separate requests. A failed run
can leave a tag or draft behind. Inspect it before attempting another release.

Configure the following GitHub Actions settings:

- Set repository variables `DEVELOPMENT_NODE_ARM64_SHA256` to the SHA-256 of the
  Node 24.11.1 arm64 executable and `DEVELOPMENT_RUSTC_VERSION` to the full
  `rustc --version` output for Rust 1.92.0 on the macOS 15 arm64 runner with Xcode 16.4.
- In `development-publication`, set variable `DEVELOPMENT_ED25519_PUBLIC_KEY`
  to the trusted public key in PEM format. The publisher uses the built-in
  `github.token`.

During the configuration audit, verify that immutable releases are enabled
for the repository. If disabled, a mutable prerelease can go live before the
post-publication check fails. Desktop discovery rejects mutable releases.

1. Review the full commit, including the root package version. Set
   `REVIEWED_DEVELOPMENT_SHA` in `development-review` to that SHA. A push to
   `release/development` triggers [the unsigned build](../.github/workflows/development-build.yml).
   It builds for Apple silicon.
2. Download `unsigned-<sha>-<attempt>` from the successful run. Compare the
   manifest and ZIP hashes with the build log, review both files and
   [sign them](#signing). Keep the private key off GitHub.
3. Independently verify the source commit and build run. Set
   `APPROVED_DEVELOPMENT_SHA` in `development-publication` to the full approved
   SHA. Keep this variable scoped to that environment.
4. Run [Publish Development prerelease](../.github/workflows/development-publish.yml)
   on the default branch with the build run ID, reviewed SHA and single base64
   line from `candidate.sig`. The publisher
   uses Node 24.11.1 and compares the build workflow blob at the approved commit
   with the default branch revision selected for publication. It verifies the
   run and artifact digest, limits the outer archive to 2 GiB plus 36 MiB,
   and checks the signature on the manifest (up to 32 MiB) before
   extracting the signed payload (up to 2 GiB). It verifies the tag and draft
   assets immediately before publishing and checks the immutable prerelease
   afterward. Use a fresh `development-<version>` tag for each release.

### Build locally

Use a clean, dedicated checkout of the full commit that has been independently reviewed.
The four submodules must be initialized at the revisions recorded by that commit. The
builder uses the selected native Node binary and Rust toolchain, the macOS SDK, and
populated offline npm and Cargo caches. Install the Rust target for the selected
architecture. The build changes the checkout's ignored dependency and build directories.

Run the builder with the selected Node binary. Supply the reviewed commit separately,
the exact Node version and SHA256, and the complete output of rustc --version.
The output directory must be new and outside the checkout. The notes file contains
the release notes for the candidate.

```sh
node desktop/scripts/build-desktop-candidate.mjs \
  --commit <full-commit> --reviewed-commit <full-commit> \
  --version <portal-version> --arch <arm64-or-x64> \
  --node-version <node-version> --node-sha256 <sha256> \
  --rust-version '<rustc-version-output>' --schema-min <number> --schema-max <number> \
  --notes /absolute/path/notes.txt --output /absolute/path/new-candidate
```

The schema maximum must equal the build's written schema. The bundle carries the
source identity in release.json. The signed manifest also records installed package
versions and paths, submodule revisions and lockfile hashes, Node hash, and ZIP size
and hash. The builder uses a fresh temporary Cargo target directory and removes it
after preparing the candidate. The root install links the two local Symbiote
submodules. Their tracked source and lockfiles are staged directly, while Agent Pool
and Project Graph receive separate offline npm installs. The Symbiote submodules
must have no local node_modules directories that could shadow the pinned source.
Apple distribution signing remains a separate Tauri build configuration.

Candidate staging excludes internal reports and keeps license notices. The builder
remaps Rust build paths, rejects detected builder paths, links and macOS metadata,
compares the bundled runtime with staging and verifies the ZIP against the app.

### Signing

The Ed25519 key stays in one protected file on the Mac that signs: see
[Signing key](RECOVERY.md#signing-key). Review the manifest and payload before signing by hand.

```sh
node desktop/scripts/sign-desktop-candidate.mjs \
  --directory /absolute/path/new-candidate --key /absolute/path/ed25519.pem
```

The signer writes candidate.sig and SHA256SUMS. The detached signature covers
the exact UTF-8 bytes of candidate.json. Checksums alone do not authorize a release.

### Trust and updates in Runtime Control

Obtain the signing public key independently of the download and provision it as
`<stateDir>/runtime-continuity/desktop-updates/trusted-public-key.pem`, outside
the app and candidate. It must be owned by the installation user and must not be
group- or world-writable. Keep its parent directories protected from other users.

In **Runtime Control > Desktop update**, choose **Check Development releases**.
The app needs a known installed commit. It searches up to 10 pages of 100 public
releases each from `rnd-pro/mcp-agent-portal` within a 60-second window.
It checks newer Development prereleases in descending version order against
the Mac architecture and state schema. Before downloading the ZIP, it compares
GitHub’s archive size and SHA-256 with the signed manifest. If the last page
is full and no match is found, the app reports an incomplete search.

Choose **Download and stage Development release** to recheck the selection,
verify the ZIP and extract it. For manual staging, enter a local folder or HTTPS
directory containing `candidate.json`, `candidate.sig` and `candidate.zip`, then
choose **Stage release**. Manual HTTPS sources cannot redirect or embed credentials.

Staging leaves the running app unchanged. Choose **Preview installation** to
review the handover, then **Install and restart** to authorize activation.
