// Test preload (`node --import`, set in the npm test scripts): every test process runs in its own isolated run
// (packages/agent-pool-mcp/src/isolation/isolated-run.js): a private root in the system temp folder with HOME,
// XDG and the isolation variables inside it, so no suite reads or writes the real ~/.agent-portal (settings,
// state snapshot, chats, per-project folders, the Agent Pool ledger), ~/.local-gateway or a provider CLI home.
// Writes into a real profile and login Keychain access are refused in-process, spawned servers inherit the
// isolation (and a refusing `security` first on PATH), and the root is registered and removed after the run, or
// by the next host sweep when this one was killed. The inherited path variables are dropped and the shared harness
// variables set (packages/agent-pool-mcp/src/runtime/harness-isolation.js): no built-in local gateway, bundled
// core MCP servers, secrets in a file store. A test file run directly without this preload is still guarded:
// the path helpers (src/node/ops/isolation.js) install the same guards.
// The preload also drops what a running Portal passes to its backend and agent runs, so a suite started from an
// agent's shell gives the same results as one started from a terminal.
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

import { startIsolatedRun } from '../../packages/agent-pool-mcp/src/isolation/isolated-run.js';
import { assertDestination } from '../../packages/agent-pool-mcp/src/isolation/path-guard.js';
import { RUNNING_PORTAL_VARIABLES } from './running-portal.js';

const { HARNESS_CLEAR_VARIABLES, HARNESS_PROFILES, harnessIsolatedEnv } = await import('../../packages/agent-pool-mcp/src/runtime/harness-isolation.js');
const { getPortalStatePath } = await import('../../packages/agent-pool-mcp/src/runtime/paths.js');

// TMPDIR can be inside a real checkout. Fixtures may discover only repositories below it.
let ceiling = resolve(tmpdir());
let inherited = process.env.GIT_CEILING_DIRECTORIES;
if (!inherited?.split(delimiter).includes(ceiling)) {
  process.env.GIT_CEILING_DIRECTORIES = inherited ? ceiling + delimiter + inherited : ceiling;
}

const { home } = await startIsolatedRun({
  owner: 'agent-portal-tests',
  processOwned: true,
  profiles: [...HARNESS_PROFILES],
  prefix: 'agent-portal-test-home',
  clearEnv: [
    ...HARNESS_CLEAR_VARIABLES,
    ...RUNNING_PORTAL_VARIABLES,
  ],
  productEnv: harnessIsolatedEnv,
});

// What a test forgets in the temp folder goes with the run. The name is short: a socket path may have 104 characters.
process.env.TMPDIR = join(dirname(home), 't');
mkdirSync(process.env.TMPDIR, { recursive: true });

const { portalConfigPath, portalStateDir, sharedPortalDir } = await import('../../src/node/ops/portal-paths.js');
for (let resolved of [home, sharedPortalDir(), portalConfigPath(), portalStateDir(), getPortalStatePath()]) {
  assertDestination(resolved, { profiles: [...HARNESS_PROFILES] });
}
