// Test preload (`node --import`, set in the npm test scripts): every test process runs in its own isolated run
// (packages/agent-pool-mcp/src/isolation/isolated-run.js): a private root in the system temp folder with HOME,
// XDG and the isolation variables inside it, so no suite reads or writes the real ~/.agent-portal (settings,
// state snapshot, chats, per-project folders, the Agent Pool ledger), ~/.local-gateway or a provider CLI home.
// Writes into a real profile are refused in-process, spawned servers inherit the isolation, and the root is
// registered and removed after the run, or by the next run when this one was killed. A test file run directly
// without this preload is still guarded: the path helpers (src/node/ops/isolation.js) install the same guard.
import path from 'node:path';

import { startIsolatedRun } from '../../packages/agent-pool-mcp/src/isolation/isolated-run.js';
import { assertDestination } from '../../packages/agent-pool-mcp/src/isolation/path-guard.js';

const { HARNESS_PROFILES, getPortalStatePath } = await import('../../packages/agent-pool-mcp/src/runtime/paths.js');

// Inherited path variables could point anywhere (also into a real profile): the defaults under the isolated
// HOME apply instead.
let clearEnv = [
  'PORTAL_STATE_DIR',
  'AGENT_PORTAL_CONFIG_DIR',
  'PORTAL_CONFIG_DIR',
  'PORTAL_CONFIG_PATH',
  'PORTAL_STATE_PATH',
  'PORTAL_WAL_PATH',
  'PORTAL_CHATS_DIR',
  'PORTAL_LOCAL_GATEWAY_DIR',
  'PORTAL_MEMORY_PATH',
  'PORTAL_FLYWHEEL_PATH',
  'AGENT_PORTAL_RUNTIME_DIR',
  'AGENT_PORTAL_TMP_DIR',
  'AGENT_PORTAL_MEMORY_ROOT',
  'AGENT_PORTAL_SKILLS_ROOT',
  'AGENT_PORTAL_OPEN_LIBRARY_DIR',
  'AGENT_POOL_COOLDOWN_FILE',
  'AGENT_POOL_PROFILE_DIR',
  'KIMI_CODE_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
];

const { home } = await startIsolatedRun({
  owner: 'agent-portal-tests',
  profiles: [...HARNESS_PROFILES],
  prefix: 'agent-portal-test-home',
  clearEnv,
  productEnv: (home) => {
    let portalHome = path.join(home, '.agent-portal');
    return {
      AGENT_POOL_LEDGER_DIR: path.join(portalHome, 'agent-pool-ledger'),
      AGENT_POOL_SESSION_USAGE_DIR: path.join(portalHome, 'claude-session-usage'),
      AGENT_POOL_AVAILABILITY_FILE: path.join(portalHome, 'provider-availability.json'),
      // No suite starts the built-in local gateway: no port 80 listener, no portal.local mDNS announcement.
      PORTAL_LOCAL_GATEWAY: 'off',
      // Core MCP servers run from the checkout's submodules, never from the npm release through npx: a released
      // Project Graph starts its own gateway on port 80 when the temporary HOME has none running.
      AGENT_PORTAL_BUNDLED_SERVERS: '1',
      // Secrets stay in a file under the isolated home instead of the login Keychain.
      PORTAL_SECRET_STORE: 'file',
    };
  },
});

const { portalConfigPath, portalStateDir, sharedPortalDir } = await import('../../src/node/ops/portal-paths.js');
for (let resolved of [home, sharedPortalDir(), portalConfigPath(), portalStateDir(), getPortalStatePath()]) {
  assertDestination(resolved, { profiles: [...HARNESS_PROFILES] });
}
