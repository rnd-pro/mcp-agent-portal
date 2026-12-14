#!/usr/bin/env node
// Integrated demo of the Sandbox isolation mode on macOS (Agent Pool src/isolation/sandbox): operation
// profiles with a Sandbox policy saved through the resource editor's store, Sandbox runs under the host queue
// (a workload whose escape attempts are all denied, a local server on a leased port, a long sleeper), and
// commands refused before launch with their reasons. It prints one JSON report: every run with its required
// and effective mode, canary and timings, the refusals, the measured launch overhead and the cleanup.
//
// The script runs itself as an isolated run: the real profile, the login Keychain and the local gateway are
// never used; every file is synthetic. With --port it also serves the Portal on 127.0.0.1, where Runtime
// Control shows the host probe, the runs and the refusals, and the resource editor shows the Sandbox
// policies. Ctrl+C ends it and stops the sleeper; the isolated run's root is removed at once, and the killed
// sleeper's Sandbox root at the registry's next sweep (its owner is gone).
//
// Usage: node scripts/diagnostics/macos-sandbox-demo.js [--port <port>]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { startIsolatedRun } from '../../packages/agent-pool-mcp/src/isolation/isolated-run.js';
import { HARNESS_CLEAR_VARIABLES, HARNESS_PROFILES, harnessIsolatedEnv } from '../../packages/agent-pool-mcp/src/runtime/harness-isolation.js';
import { LEASED_PORT, demoProfiles, escapeWorkload, localServerWorkload, measureOverhead, refusalCases } from './macos-sandbox-demo-parts.js';

const LONG_MS = 30 * 60_000;

let { values } = parseArgs({
  options: {
    port: {
      type: 'string',
    },
  },
});
let port = values.port === undefined ? null : Number(values.port);
if (port !== null && (!Number.isInteger(port) || port <= 0)) {
  process.stderr.write('usage: macos-sandbox-demo.js [--port <port>]\n');
  process.exit(64);
}

let run = await startIsolatedRun({
  owner: 'macos-sandbox-demo',
  profiles: [...HARNESS_PROFILES],
  prefix: 'macos-sandbox-demo',
  clearEnv: [...HARNESS_CLEAR_VARIABLES],
  productEnv: home => ({
    ...harnessIsolatedEnv(home),
    ...(port ? { AGENT_PORTAL_PORT: String(port) } : {}),
  }),
});

const { writePortalConfig } = await import('../../src/node/ops/config-file.js');
const { readHostProfiles, saveHostProfiles } = await import('../../src/node/resource-policy/host-profiles.js');
const { sandboxBackend, unavailableBackend } = await import('../../packages/agent-pool-mcp/src/isolation/sandbox/sandbox-backend.js');
const { OperationLedger } = await import('../../packages/agent-pool-mcp/src/operations/operation-ledger.js');
const { injectedSignals } = await import('../../packages/agent-pool-mcp/src/operations/host-signals.js');
const { runOperation } = await import('../../packages/agent-pool-mcp/src/operations/operation-runner.js');
const { admitOperation } = await import('../../packages/agent-pool-mcp/src/operations/isolation-admission.js');

writePortalConfig({
  mcpServers: {},
  projects: [],
  globalCli: {},
  activeProjectIds: [],
});
let saved = saveHostProfiles({
  baseRevision: readHostProfiles().revision,
  profiles: demoProfiles(),
});
if (!saved.ok) throw new Error(`demo profiles not saved: ${saved.errors.join(' ')}`);

let outside = path.join(run.root, 'outside');
fs.mkdirSync(outside);
let operations = new OperationLedger({
  readSignals: () => injectedSignals({ cpuCount: 8, load1m: 0, totalMb: 16384, availableMb: 12000, pressureLevel: 1, swapTotalMb: 4096, swapUsedMb: 0, gpuUtilizationPct: 0, diskFreeMb: 100_000 }),
});
let real = sandboxBackend();
let probe = real.probe({ force: true });
let admissions = [];
// The real backend; the demo only notes each run's root and admission time.
let backend = {
  ...real,
  prepareRun: (spec) => {
    let prepared = real.prepareRun(spec);
    if (prepared.ok) admissions.push(prepared.summary.admissionMs);
    return prepared;
  },
};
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
async function operation(options) {
  let result = await runOperation({
    stdio: 'ignore',
    operations,
    sandboxBackend: backend,
    taskId: 'T-macos-sandbox-demo',
    onEvent: (event) => {
      if (event.type === 'started') sleeperGroups.set(event.leaseId, event.pid);
      if (event.type === 'finished') sleeperGroups.delete(event.leaseId);
    },
    ...options,
  });
  return {
    label: options.label,
    profile: options.profile,
    exitReason: result.exitReason,
    exitCode: result.exitCode,
    required: result.isolation?.required ?? null,
    effective: result.isolation?.effective ?? null,
    blocked: result.isolation?.blocked ?? null,
    reason: result.isolation?.sandbox?.reason ?? null,
    canary: result.isolation?.sandbox?.canary ? `${result.isolation.sandbox.canary.checks.filter(check => check.ok).length}/${result.isolation.sandbox.canary.checks.length} in ${result.isolation.sandbox.canary.ms} ms` : null,
    network: result.isolation?.sandbox?.network ?? null,
    execMs: result.execMs,
  };
}

let runs = [];
runs.push(await operation({
  label: 'escape attempts are denied (synthetic)',
  profile: 'sandbox-offline',
  argv: [process.execPath, '-e', escapeWorkload(outside)],
}));
runs.push(await operation({
  label: 'local server on a leased port (synthetic)',
  profile: 'sandbox-local',
  argv: [process.execPath, '-e', localServerWorkload()],
  ports: [LEASED_PORT],
}));
let refusals = [];
for (let item of refusalCases(process.execPath)) {
  let outcome = await operation({
    label: `refused: ${item.label}`,
    profile: item.profile,
    argv: item.argv,
    env: {
      ...process.env,
      ...item.env,
    },
    isolation: item.isolation,
    ...(item.noBackend ? { sandboxBackend: unavailableBackend('platform-unsupported', 'No OS sandbox backend on this host (demo).') } : {}),
  });
  refusals.push({
    ...outcome,
    expected: item.expect,
    asExpected: outcome.exitReason === 'refused_isolation' && (outcome.reason ?? outcome.blocked) === item.expect,
  });
}

// Overhead: admissions of the runs above and a few more, and launch timings under one admitted profile.
let overhead = null;
for (let index = 0; index < 8; index++) {
  let admitted = await admitOperation({
    policy: operations.policy(),
    profileName: 'sandbox-offline',
    env: process.env,
    argv: ['/usr/bin/true'],
    backend,
  });
  if (index === 7) {
    overhead = measureOverhead({
      wrapper: /** @type {string[]} */ (admitted.argv).slice(0, 3),
      env: admitted.env,
      cwd: /** @type {string} */ (admitted.cwd),
      admissionMs: admissions,
    });
  }
  admitted.release();
}
let leftRoots = fs.readdirSync(path.dirname(run.root)).filter(name => name.startsWith(`agent-pool-sandbox-${process.pid}-`));
let outsideLeft = fs.readdirSync(outside);

if (port) {
  operation({
    label: 'long Sandbox run (synthetic sleeper)',
    profile: 'sandbox-offline',
    argv: [process.execPath, '-e', `setTimeout(() => {}, ${LONG_MS})`],
  });
}

process.stdout.write(`${JSON.stringify({
  ok: runs.every(item => item.exitReason === 'success') && refusals.every(item => item.asExpected) && !leftRoots.length && !outsideLeft.length,
  demoPid: process.pid,
  isolatedRoot: run.root,
  probe,
  runs,
  refusals,
  overhead,
  cleanup: {
    sandboxRootsLeft: leftRoots.length,
    filesEscaped: outsideLeft.length,
  },
  ...(port ? { url: `http://127.0.0.1:${port}/#runtime` } : {}),
}, null, 2)}\n`);

if (port) {
  const { startWebServer } = await import('../../src/node/server/web-server.js');
  let { server } = startWebServer(path.join(run.home, 'projects'));
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  process.stdout.write(`Runtime Control: http://127.0.0.1:${port}/#runtime  Resource editor: http://127.0.0.1:${port}/#resource-groups?view=policy  (Ctrl+C ends the demo)\n`);
}
