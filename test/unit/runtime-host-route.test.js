// `GET /api/runtime/host` serves the read-only host resources view of Runtime Control: signals with explicit
// missing values, leases with their process ownership, waiters with reasons and positions, and the history.
// The ledger is a temporary directory with an injected clock, process table and metrics; nothing is signalled.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as settle } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRuntimeRoutes } from '../../src/node/server/api-routes-runtime.js';
import { currentHostSnapshot, hostFeed, notifyHostSettings } from '../../src/node/host-feed.js';
import { createViewPublisher } from '../../src/node/proxy/portal-views.js';
import { SlotLedger } from '../../packages/agent-pool-mcp/src/runner/slot-ledger.js';
import { injectedSignals } from '../../packages/agent-pool-mcp/src/operations/host-signals.js';
import { OperationLedger } from '../../packages/agent-pool-mcp/src/operations/operation-ledger.js';
import { resolveHostResourcesPolicy, resolveVector } from '../../packages/agent-pool-mcp/src/operations/profiles.js';
import { sandboxBackend } from '../../packages/agent-pool-mcp/src/isolation/sandbox/sandbox-backend.js';

const SIGNALS = injectedSignals({
  cpuCount: 14,
  load1m: 2,
  totalMb: 24576,
  availableMb: 12000,
  pressureLevel: 1,
  swapTotalMb: 7168,
  swapUsedMb: 100,
  diskFreeMb: 100_000,
});

it('shares the host sampler and retains a quota hold across a slow sample and reset', async () => {
  let graph = new EventEmitter();
  let proxy = {};
  let first = Promise.withResolvers();
  let reads = 0;
  let reset = Date.now() + 3600000;
  let week = { window: 'seven_day', resetsAt: reset, utilization: 0.2, units: null };
  let quota = { provider: 'local', known: true, windows: [week] };
  let host = { signals: SIGNALS, sampledAt: SIGNALS.sampledAt };
  let readers = {
    host: () => ++reads === 1 ? first.promise : { ...host, sampledAt: host.sampledAt + reads },
    quota: () => quota,
    runtime: () => ({ server: { uptime: reads } }),
    workspaces: () => ({ items: [] }),
  };
  let updates = [];
  let failures = [];
  let views = createViewPublisher({ graph, proxy, sources: { host: args => hostFeed({ ...args, readers }) } });
  let subscribe = () => views.open('local', { view: 'host' }, null,
    item => updates.push(item), error => failures.push(error));
  try {
    let stopOne = subscribe();
    let stopTwo = subscribe();
    assert.equal(reads, 1);
    stopOne();
    quota = { ...quota, status: 'rejected', window: 'five_hour', resetsAt: reset };
    graph.emit('commit', { ops: [{ path: 'tasks/a', value: { status: 'done' } }] });
    quota = { ...quota, resetsAt: Date.now() - 1 };
    notifyHostSettings();
    notifyHostSettings();
    first.resolve(host);
    await settle();
    assert.deepEqual(failures, []);
    assert.equal(reads, 2);
    assert.equal(updates.length, 3);
    assert.equal(updates[0].kind, 'snapshot');
    assert.equal(updates[1].ops[0].set.quota.status, 'rejected');
    assert.deepEqual(updates[2].ops[0].set.quota.windows, [week]);
    assert.equal(updates[2].ops[0].set.quota.status, undefined);
    assert.ok(currentHostSnapshot(proxy));
    stopTwo();
    notifyHostSettings();
    assert.equal(reads, 2);
    assert.equal(graph.listenerCount('commit'), 0);
    assert.equal(currentHostSnapshot(proxy), null);
  } finally {
    views.close();
  }
});

async function getHost(routes) {
  let response = {};
  await routes['GET /api/runtime/host']({}, {
    writeHead: (status) => {
      response.status = status;
    },
    end: (body) => {
      response.body = JSON.parse(body);
    },
  });
  return response;
}

describe('GET /api/runtime/host', () => {
  let dir;
  let clock;
  let processes;
  let operations;
  let policy;

  let holder = (pid) => {
    let startedAt = clock.now - 1000;
    processes.set(pid, {
      pid,
      ppid: 1,
      pgid: pid,
      startedAt,
      rssKb: 1000,
      cpuPct: 0,
      cpuSeconds: 0,
      name: 'node',
    });
    return {
      pid,
      startedAt,
      name: 'node',
    };
  };

  let request = (pid, profile, taskId) => {
    let { vector, light } = resolveVector(policy, profile);
    return operations.request({
      key: `auto:${taskId}`,
      explicitKey: false,
      profile,
      vector,
      light,
      holder: holder(pid),
      project: 'fixture',
      taskId,
      label: `${profile} --token=abc123`,
      command: 'npm',
    });
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-host-'));
    clock = { now: 1_000_000 };
    processes = new Map();
    policy = resolveHostResourcesPolicy({ rampMs: 0 });
    operations = new OperationLedger({
      ledger: new SlotLedger({ dir, now: () => clock.now }),
      readSignals: () => SIGNALS,
      readPolicy: () => policy,
      readTable: () => ({ readAt: clock.now, rows: new Map(processes) }),
      pidExists: pid => processes.has(pid),
      now: () => clock.now,
      host: 'test-host',
    });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('sees budget changes before the next grant without cancelling an existing operation', async () => {
    let routes = createRuntimeRoutes({ proxyManager: null, projectRoot: dir, operations });
    await request(700, 'build', 'running');
    policy = resolveHostResourcesPolicy({ budgetPercent: 0 });
    await request(701, 'light-test', 'pending');
    let held = (await getHost(routes)).body;
    assert.equal(held.budget.mode, 'hold');
    assert.equal(held.budget.limit, 0);
    assert.deepEqual(held.leases.map(item => item.taskId), ['running']);
    assert.deepEqual(held.waiting.map(item => item.taskId), ['pending']);
    policy = resolveHostResourcesPolicy({ budgetPercent: 50 });
    await operations.reconcile();
    let resumed = (await getHost(routes)).body;
    // Half of the 22 agents the injected 12000 MB hold.
    assert.equal(resumed.budget.limit, 11);
    assert.equal(resumed.capacity.budget.cpu, 5);
    assert.equal(resumed.leases.length, 2);
    assert.equal(resumed.waiting.length, 0);
  });

  it('reports leases, waiters with reasons, history and missing signals without command lines', async () => {
    let browser = await request(700, 'browser', 'A');
    await request(701, 'browser', 'B');
    let build = await request(702, 'build', 'C');
    await operations.release(build.lease.leaseId, { exitReason: 'success', exitCode: 0 });

    let { status, body } = await getHost(createRuntimeRoutes({ proxyManager: null, projectRoot: dir, operations }));

    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.signals.cpu.count, 14);
    assert.equal(body.signals.gpu.utilizationPct.value, null);
    assert.ok(body.signals.gpu.utilizationPct.missing);
    assert.ok(body.capacity.unknown.includes('gpu'));
    assert.equal(body.capacity.exclusiveHeld['browser:shared'], browser.lease.leaseId);
    assert.deepEqual(body.leases.map(lease => [lease.taskId, lease.state, lease.holder.pid]), [
      [
        'A',
        'granted',
        700,
      ],
    ]);
    assert.equal(body.waiting.length, 1);
    assert.equal(body.waiting[0].taskId, 'B');
    assert.equal(body.waiting[0].wait.reason, 'exclusive_held');
    assert.equal(body.waiting[0].wait.position, 1);
    assert.equal(body.waiting[0].wait.blockedBy[0].taskId, 'A');
    assert.equal(body.history.length, 1);
    assert.equal(body.history[0].exitReason, 'success');
    assert.doesNotMatch(JSON.stringify(body), /abc123/);
  });
  it('reconciles a crashed holder before showing it: no running lease, a history entry with the reason', async () => {
    let crashed = await request(710, 'build', 'D');
    processes.delete(710);
    clock.now += 1000;
    let { body } = await getHost(createRuntimeRoutes({ proxyManager: null, projectRoot: dir, operations }));
    assert.deepEqual(body.leases, []);
    let entry = body.history.find(item => item.leaseId === crashed.lease.leaseId);
    assert.equal(entry.exitReason, 'abandoned_granted');
    assert.equal(entry.lost.reason, 'holder process gone');
    let probe = sandboxBackend().probe();
    assert.equal(body.modes.sandbox.available, probe.ok, 'Sandbox follows the host probe of the OS sandbox backend');
    if (!probe.ok) assert.match(body.modes.sandbox.reason, /refused before launch/);
  });

  it('marks a Portal running as an isolated run as a synthetic environment', () => {
    let response = {};
    createRuntimeRoutes({ proxyManager: null, projectRoot: dir, operations })['GET /api/runtime/environment']({}, {
      writeHead: () => {},
      end: (body) => {
        response = JSON.parse(body);
      },
    });
    assert.equal(response.synthetic, true, 'the test preload makes this process an isolated run');
    assert.equal(response.modes.isolated.available, true);
  });
});
