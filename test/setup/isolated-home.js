// Test preload (`node --import`, set in the npm test scripts): every test process runs against its own
// temporary home, so no suite reads or writes the real ~/.agent-portal (settings, state snapshot, chats,
// per-project folders, the Agent Pool ledger). HOME moves too, because code that falls back to `os.homedir()`
// would otherwise reach the real home; spawned servers inherit it. Under the test runner the path helpers
// refuse the real home (src/node/ops/portal-paths.js), and this preload checks the resolved paths first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const realPortalHome = path.join(os.userInfo().homedir, '.agent-portal');
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), `agent-portal-test-home-${process.pid}-`));
const portalHome = path.join(testHome, '.agent-portal');

process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
// Overrides that point elsewhere are dropped: the defaults under the temporary HOME apply.
let pathOverrides = [
  'PORTAL_STATE_DIR',
  'AGENT_PORTAL_CONFIG_DIR',
  'PORTAL_CONFIG_DIR',
  'PORTAL_CONFIG_PATH',
  'PORTAL_STATE_PATH',
  'PORTAL_WAL_PATH',
  'PORTAL_CHATS_DIR',
  'PORTAL_LOCAL_GATEWAY_DIR',
];
for (let name of pathOverrides) delete process.env[name];
process.env.AGENT_POOL_LEDGER_DIR = path.join(portalHome, 'agent-pool-ledger');
process.env.AGENT_POOL_SESSION_USAGE_DIR = path.join(portalHome, 'claude-session-usage');
process.env.AGENT_POOL_AVAILABILITY_FILE = path.join(portalHome, 'provider-availability.json');
// No suite starts the built-in local gateway: no port 80 listener, no portal.local mDNS announcement.
process.env.PORTAL_LOCAL_GATEWAY = 'off';
// Core MCP servers run from the checkout's submodules, never from the npm release through npx: a released
// Project Graph starts its own gateway on port 80 when the temporary HOME has none running.
process.env.AGENT_PORTAL_BUNDLED_SERVERS = '1';

const { portalConfigPath, portalStateDir, sharedPortalDir } = await import('../../src/node/ops/portal-paths.js');
const { getPortalStatePath } = await import('../../packages/agent-pool-mcp/src/runtime/paths.js');
let resolvedPaths = [
  os.homedir(),
  sharedPortalDir(),
  portalConfigPath(),
  portalStateDir(),
  getPortalStatePath(),
];
for (let resolved of resolvedPaths) {
  let relative = path.relative(realPortalHome, resolved);
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
    throw new Error(`Test isolation: ${resolved} is inside the real ${realPortalHome}.`);
  }
}

process.on('exit', () => {
  fs.rmSync(testHome, {
    recursive: true,
    force: true,
  });
});
