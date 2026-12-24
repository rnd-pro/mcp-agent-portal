// Test preload (`node --import`, set in the npm test scripts): every test process runs in its own isolated run
// (packages/agent-pool-mcp/src/isolation/isolated-run.js): a private root in the system temp folder with HOME,
// XDG and the isolation variables inside it, so no suite reads or writes the real ~/.agent-portal (settings,
// state snapshot, chats, per-project folders, the Agent Pool ledger), ~/.local-gateway or a provider CLI home.
// Writes into a real profile and login Keychain access are refused in-process, spawned servers inherit the
// isolation (and a refusing `security` first on PATH), and the root is registered and removed after the run, or
// by the next run when this one was killed. The inherited path variables are dropped and the shared harness
// variables set (packages/agent-pool-mcp/src/runtime/harness-isolation.js): no built-in local gateway, bundled
// core MCP servers, secrets in a file store. A test file run directly without this preload is still guarded:
// the path helpers (src/node/ops/isolation.js) install the same guards.
// The preload also drops what a running Portal passes to its backend and agent runs, so a suite started from an
// agent's shell gives the same results as one started from a terminal.
import { tmpdir } from 'node:os';
import { delimiter, resolve } from 'node:path';

import { startIsolatedRun } from '../../packages/agent-pool-mcp/src/isolation/isolated-run.js';
import { assertDestination } from '../../packages/agent-pool-mcp/src/isolation/path-guard.js';

const { HARNESS_CLEAR_VARIABLES, HARNESS_PROFILES, harnessIsolatedEnv } = await import('../../packages/agent-pool-mcp/src/runtime/harness-isolation.js');
const { getPortalStatePath } = await import('../../packages/agent-pool-mcp/src/runtime/paths.js');

const RUNNING_PORTAL_VARIABLES = [
  'AGENT_POOL_DEPTH',
  'AGENT_PORTAL_TASK_SECRET',
  'PORTAL_CONFIG_REQUIRED',
  'PORTAL_DESKTOP_BUNDLE',
  'PORTAL_DESKTOP_MANAGED',
  'PORTAL_DESKTOP_PID',
  'PORTAL_DESKTOP_TRIAL',
  'PORTAL_MCP_URL',
  'PORTAL_MODE',
  'PORTAL_RUNTIME_ACTIVATION',
  'PORTAL_RUNTIME_GENERATION',
];

// TMPDIR can be inside a real checkout. Fixtures may discover only repositories below it.
let ceiling = resolve(tmpdir());
let inherited = process.env.GIT_CEILING_DIRECTORIES;
if (!inherited?.split(delimiter).includes(ceiling)) {
  process.env.GIT_CEILING_DIRECTORIES = inherited ? ceiling + delimiter + inherited : ceiling;
}

const { home } = await startIsolatedRun({
  owner: 'agent-portal-tests',
  profiles: [...HARNESS_PROFILES],
  prefix: 'agent-portal-test-home',
  clearEnv: [
    ...HARNESS_CLEAR_VARIABLES,
    ...RUNNING_PORTAL_VARIABLES,
  ],
  productEnv: harnessIsolatedEnv,
});

const { portalConfigPath, portalStateDir, sharedPortalDir } = await import('../../src/node/ops/portal-paths.js');
for (let resolved of [home, sharedPortalDir(), portalConfigPath(), portalStateDir(), getPortalStatePath()]) {
  assertDestination(resolved, { profiles: [...HARNESS_PROFILES] });
}
