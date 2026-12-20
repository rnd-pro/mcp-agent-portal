#!/usr/bin/env node
// Resource Groups board demo on a synthetic profile. The script runs itself as an isolated run (Agent Pool
// src/isolation) and starts the Portal web server without Agent Pool, like the preview whose board failed
// with "Server not running" while Runtime Control worked: the board reads its groups from Agent Pool, the
// Runtime panel only from HTTP routes. Signals drive the rest, so a browser can watch each state:
// - SIGUSR1 starts Agent Pool (the step that preview skipped); the board's Retry then loads the groups;
// - SIGUSR2 ends the Agent Pool process with SIGTERM, an exit the Portal does not respawn; the board's next
//   request starts it again.
// The capability policy has explicit role grants, two pending requests and two invocations (one rendered
// under an operation lease, one refused), and a partial host profile, for the editor behind the policy toggle.
// No model, no paid resource, no network beyond loopback.
//
// Usage: node scripts/diagnostics/resource-board-demo.js --port <port>
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { startIsolatedRun } from '../../packages/agent-pool-mcp/src/isolation/isolated-run.js';
import { HARNESS_CLEAR_VARIABLES, HARNESS_PROFILES, harnessIsolatedEnv } from '../../packages/agent-pool-mcp/src/runtime/harness-isolation.js';
import { demoPolicy } from './capability-grant-demo-parts.js';
import { boardFixtureEnv, partialHostProfiles, seedResourceBoard } from './resource-board-fixture.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DESCRIPTOR = path.join(REPO, 'packages', 'agent-pool-mcp', 'examples', 'capability-extensions', 'clay-forest', 'descriptor.json');
const POOL = 'agent-pool';

let { values } = parseArgs({
  options: {
    port: {
      type: 'string',
    },
  },
});
let port = Number(values.port);
if (!Number.isInteger(port) || port <= 0) {
  process.stderr.write('usage: resource-board-demo.js --port <port>\n');
  process.exit(64);
}

let run = await startIsolatedRun({
  owner: 'resource-board-demo',
  profiles: [...HARNESS_PROFILES],
  prefix: 'resource-board-demo',
  clearEnv: [...HARNESS_CLEAR_VARIABLES],
  productEnv: home => ({
    ...harnessIsolatedEnv(home),
    ...boardFixtureEnv(home),
    AGENT_PORTAL_PORT: String(port),
  }),
});

const { writePortalConfig } = await import('../../src/node/ops/config-file.js');
const { startWebServer } = await import('../../src/node/server/web-server.js');

writePortalConfig({
  mcpServers: {},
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
    hostResources: {
      profiles: partialHostProfiles(),
    },
  },
});

let projectsRoot = path.join(run.home, 'projects');
let seeded = await seedResourceBoard(projectsRoot);

let { server, proxyManager } = startWebServer(projectsRoot);
await new Promise((resolve, reject) => {
  server.once('listening', resolve);
  server.once('error', reject);
});

function say(event) {
  process.stdout.write(`${JSON.stringify({
    at: new Date().toISOString(),
    ...event,
  })}\n`);
}

process.on('SIGUSR1', () => {
  proxyManager.spawnServer(POOL);
  say({
    event: 'agent-pool started',
    pid: proxyManager.servers.get(POOL)?.pid ?? null,
  });
});
process.on('SIGUSR2', () => {
  let pid = proxyManager.servers.get(POOL)?.pid ?? null;
  if (pid) process.kill(-pid, 'SIGTERM');
  say({
    event: 'agent-pool ended with SIGTERM',
    pid,
  });
});
process.on('exit', () => proxyManager.stopAll());

say({
  event: 'ready',
  url: `http://127.0.0.1:${port}/#resource-groups`,
  pid: process.pid,
  isolatedRoot: run.root,
  agentPool: 'not started',
  ...seeded,
});
