#!/usr/bin/env node
// Interactive preview of the isolation rollout on a synthetic profile: the resource editor (operation profiles
// with their isolation modes, the workflow capabilities card), Runtime Control (queue, leases and history with
// the required and effective mode and the block reason) and the settings history (redacted diff, two-step
// restore). The script runs itself as an isolated run (Agent Pool src/isolation): the real profile, the login
// Keychain and the local gateway are never used. Operations are harmless sleepers under the host queue; a
// Sandbox run and a risky run are refused before launch. Stop it with Ctrl+C: the sleepers end and the
// isolated root is removed.
//
// Usage: node scripts/diagnostics/isolation-rollout-preview.js --port <port>
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { startIsolatedRun } from '../../packages/agent-pool-mcp/src/isolation/isolated-run.js';
import { HARNESS_CLEAR_VARIABLES, HARNESS_PROFILES, harnessIsolatedEnv } from '../../packages/agent-pool-mcp/src/runtime/harness-isolation.js';
import { demoPolicy } from './capability-grant-demo-parts.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DESCRIPTOR = path.join(REPO, 'packages', 'agent-pool-mcp', 'examples', 'capability-extensions', 'clay-forest', 'descriptor.json');
const LONG_MS = 30 * 60_000;

let { values } = parseArgs({
  options: {
    port: {
      type: 'string',
    },
  },
});
let port = Number(values.port);
if (!Number.isInteger(port) || port <= 0) {
  process.stderr.write('usage: isolation-rollout-preview.js --port <port>\n');
  process.exit(64);
}

let run = await startIsolatedRun({
  owner: 'isolation-rollout-preview',
  profiles: [...HARNESS_PROFILES],
  prefix: 'isolation-rollout-preview',
  clearEnv: [...HARNESS_CLEAR_VARIABLES],
  productEnv: home => ({
    ...harnessIsolatedEnv(home),
    AGENT_PORTAL_PORT: String(port),
  }),
});

const { writePortalConfig, updatePortalConfig } = await import('../../src/node/ops/config-file.js');
const { OperationLedger } = await import('../../packages/agent-pool-mcp/src/operations/operation-ledger.js');
const { injectedSignals } = await import('../../packages/agent-pool-mcp/src/operations/host-signals.js');
const { runOperation } = await import('../../packages/agent-pool-mcp/src/operations/operation-runner.js');
const { startWebServer } = await import('../../src/node/server/web-server.js');

// Three saved versions, so the settings history has two backups with a secret-like value that changes.
writePortalConfig({
  mcpServers: {
    'search-fixture': {
      command: 'node',
      args: [
        'search-fixture.js',
      ],
      env: {
        SEARCH_API_KEY: 'synthetic-value-one',
      },
    },
  },
  projects: [],
  globalCli: {},
  activeProjectIds: [],
  plugins: {
    'google-workspace': {
      enabled: false,
    },
  },
  agentPortal: {
    capabilities: demoPolicy(DESCRIPTOR),
  },
});
updatePortalConfig(config => {
  config.mcpServers['search-fixture'].env.SEARCH_API_KEY = 'synthetic-value-two';
  config.agentPortal.hostResources = {
    profiles: {
      build: {
        isolation: 'isolated',
      },
    },
  };
});
updatePortalConfig(config => {
  config.agentPortal.hostResources.profiles['nightly-e2e'] = {
    cpu: 2,
    ramMb: 2048,
    isolation: 'sandbox',
    test: true,
  };
});

let { server, proxyManager } = startWebServer(path.join(run.home, 'projects'));
await new Promise((resolve, reject) => {
  server.once('listening', resolve);
  server.once('error', reject);
});

// Admission sees an idle host, so the queue shows exclusivity and isolation, not the machine's load.
let operations = new OperationLedger({
  readSignals: () => injectedSignals({
    cpuCount: 8,
    load1m: 0,
    totalMb: 16384,
    availableMb: 12000,
    pressureLevel: 1,
    swapTotalMb: 4096,
    swapUsedMb: 0,
    gpuUtilizationPct: 0,
    diskFreeMb: 100_000,
  }),
});
let sleeper = ms => [
  process.execPath,
  '-e',
  `setTimeout(() => {}, ${ms})`,
];
// Each sleeper leads its own process group. The web server and the state graph exit on SIGINT at once, so
// the groups this script started are ended on exit, synchronously.
let sleeperGroups = new Map();
process.on('exit', () => {
  for (let group of sleeperGroups.values()) {
    try {
      process.kill(-group, 'SIGTERM');
    } catch {}
  }
});
/**
 * @param {object} options
 */
function operation(options) {
  return runOperation({
    stdio: 'ignore',
    operations,
    onEvent: (event) => {
      if (event.type === 'started') sleeperGroups.set(event.leaseId, event.pid);
      if (event.type === 'finished') sleeperGroups.delete(event.leaseId);
    },
    ...options,
  });
}

await operation({
  argv: sleeper(200),
  profile: 'light-test',
  label: 'unit tests (fixture)',
  taskId: 'T-preview-done',
});
await operation({
  argv: sleeper(LONG_MS),
  profile: 'cli-e2e',
  label: 'real CLI end-to-end (fixture)',
  taskId: 'T-preview-sandbox',
});
await operation({
  argv: sleeper(LONG_MS),
  profile: 'heavy-test',
  isolation: {
    risky: true,
  },
  label: 'migration dry run marked risky (fixture)',
  taskId: 'T-preview-risky',
});
// An ordinary operation outside the test harness: no isolation markers in its environment.
operation({
  argv: sleeper(LONG_MS),
  profile: 'browser',
  label: 'shared browser capture (fixture)',
  taskId: 'T-preview-browser',
  env: {
    PATH: process.env.PATH,
    HOME: run.home,
  },
});
operation({
  argv: sleeper(LONG_MS),
  profile: 'light-test',
  label: 'integration tests (fixture)',
  taskId: 'T-preview-tests',
});
await new Promise(resolve => setTimeout(resolve, 1500));
operation({
  argv: sleeper(LONG_MS),
  profile: 'browser',
  label: 'second browser capture waits (fixture)',
  taskId: 'T-preview-waits',
});

process.stdout.write(`${JSON.stringify({
  url: `http://127.0.0.1:${port}/#runtime`,
  pid: process.pid,
  isolatedRoot: run.root,
})}\n`);
