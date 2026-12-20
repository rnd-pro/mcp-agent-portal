#!/usr/bin/env node
// Combined preview on a synthetic profile, at pinned revisions: the resource editor (operation profiles with
// their isolation modes, partial profiles, the workflow capabilities card with role grants, pending requests
// and invocations), the Resource Groups board (Agent Pool is started with the preview), Runtime Control
// (queue, leases and history with the required and effective mode, readable refusals, crashed holders,
// suppressed duplicates and the budget against measured capacity, and the runtime version section) and the settings history (numbered versions, sources, consequences, two-step
// restore). The script runs itself as an isolated run (Agent Pool src/isolation): the real profile, the login
// Keychain and the local gateway are never used, and the shell shows a synthetic environment badge.
// Operations are harmless sleepers (preview-operations.js). Stop it with Ctrl+C: the sleepers end and the
// isolated root is removed (a crashed holder's command ends by itself within 90 s).
//
// Usage: node scripts/diagnostics/isolation-rollout-preview.js --port <port> [--allow-unpinned]
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { startIsolatedRun } from '../../packages/agent-pool-mcp/src/isolation/isolated-run.js';
import { HARNESS_CLEAR_VARIABLES, HARNESS_PROFILES, harnessIsolatedEnv } from '../../packages/agent-pool-mcp/src/runtime/harness-isolation.js';
import { demoPolicy } from './capability-grant-demo-parts.js';
import { DISPLAY_HOST, IDLE_HOST, seedOperations } from './preview-operations.js';
import { boardFixtureEnv, partialHostProfiles, seedResourceBoard } from './resource-board-fixture.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const POOL = path.join(REPO, 'packages', 'agent-pool-mcp');
const DESCRIPTOR = path.join(POOL, 'examples', 'capability-extensions', 'clay-forest', 'descriptor.json');
const AGENT_POOL_SERVER = 'agent-pool';

let { values } = parseArgs({
  options: {
    port: {
      type: 'string',
    },
    'allow-unpinned': {
      type: 'boolean',
    },
  },
});
let port = Number(values.port);
if (!Number.isInteger(port) || port <= 0) {
  process.stderr.write('usage: isolation-rollout-preview.js --port <port> [--allow-unpinned]\n');
  process.exit(64);
}

/**
 * The revisions this preview runs: the Portal commit, the Agent Pool commit it pins and the one checked out.
 * Uncommitted changes or a checkout other than the pin make the preview unreproducible: it refuses to start.
 */
function pinnedRevisions() {
  let git = (cwd, ...args) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
  }).trim();
  let revisions = {
    portal: git(REPO, 'rev-parse', 'HEAD'),
    poolPinned: git(REPO, 'ls-tree', 'HEAD', 'packages/agent-pool-mcp').split(/\s+/)[2],
    poolCheckedOut: git(POOL, 'rev-parse', 'HEAD'),
    portalClean: git(REPO, 'status', '--porcelain', '--untracked-files=no', '--ignore-submodules=all') === '',
    poolClean: git(POOL, 'status', '--porcelain', '--untracked-files=no') === '',
  };
  let problems = [
    !revisions.portalClean && 'the Portal checkout has uncommitted changes',
    !revisions.poolClean && 'the Agent Pool checkout has uncommitted changes',
    revisions.poolPinned !== revisions.poolCheckedOut && `Agent Pool ${revisions.poolCheckedOut.slice(0, 8)} is checked out, the Portal pins ${revisions.poolPinned.slice(0, 8)}`,
  ].filter(Boolean);
  return {
    revisions,
    problems,
  };
}

let pinned = pinnedRevisions();
if (pinned.problems.length && !values['allow-unpinned']) {
  process.stderr.write(`Not started: ${pinned.problems.join('; ')}. Commit or check out the pinned revisions (git submodule update), or pass --allow-unpinned.\n`);
  process.exit(65);
}

let run = await startIsolatedRun({
  owner: 'isolation-rollout-preview',
  profiles: [...HARNESS_PROFILES],
  prefix: 'isolation-rollout-preview',
  clearEnv: [...HARNESS_CLEAR_VARIABLES],
  productEnv: home => ({
    ...harnessIsolatedEnv(home),
    ...boardFixtureEnv(home),
    AGENT_PORTAL_PORT: String(port),
    AGENT_POOL_INJECTED_SIGNALS: JSON.stringify(DISPLAY_HOST),
  }),
});

const { writePortalConfig, updatePortalConfig } = await import('../../src/node/ops/config-file.js');
const { OperationLedger } = await import('../../packages/agent-pool-mcp/src/operations/operation-ledger.js');
const { injectedSignals } = await import('../../packages/agent-pool-mcp/src/operations/host-signals.js');
const { runOperation } = await import('../../packages/agent-pool-mcp/src/operations/operation-runner.js');
const { startWebServer } = await import('../../src/node/server/web-server.js');
const { attachRuntimeContinuity, claimRuntimeGeneration } = await import('../../src/node/runtime-continuity/runtime-continuity.js');
const { getStateGraph } = await import('../../src/node/state-graph.js');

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
      ...partialHostProfiles(),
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

let projectsRoot = path.join(run.home, 'projects');
let board = await seedResourceBoard(projectsRoot);

// As a backend does: the generation of the synthetic state, then the runtime version section's service.
claimRuntimeGeneration();
let { server, proxyManager } = startWebServer(projectsRoot);
await new Promise((resolve, reject) => {
  server.once('listening', resolve);
  server.once('error', reject);
});
proxyManager.spawnServer(AGENT_POOL_SERVER);
attachRuntimeContinuity({
  stateGraph: getStateGraph(),
  proxyManager,
  projectRoot: projectsRoot,
  getPort: () => port,
});

let say = line => process.stdout.write(`${line}\n`);
let operations = new OperationLedger({
  readSignals: () => injectedSignals(IDLE_HOST),
});
let { groups } = await seedOperations({
  runOperation,
  operations,
  home: run.home,
  say,
});
// The web server and the state graph exit on SIGINT at once, so Agent Pool and the sleeper groups this
// script started are ended on exit, synchronously.
process.on('exit', () => {
  proxyManager.stopAll();
  for (let group of groups.values()) {
    try {
      process.kill(-group, 'SIGTERM');
    } catch {}
  }
});

say(JSON.stringify({
  url: `http://127.0.0.1:${port}/#runtime`,
  pid: process.pid,
  isolatedRoot: run.root,
  agentPool: proxyManager.servers.get(AGENT_POOL_SERVER)?.pid ?? null,
  ...board,
  revisions: pinned.revisions,
  unpinned: pinned.problems,
}));
