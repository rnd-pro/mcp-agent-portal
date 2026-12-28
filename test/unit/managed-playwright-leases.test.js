import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createManagedPlaywrightLeases } from '../../src/node/browser/managed-playwright-leases.js';
import { admitInline, runUnderLease } from '../../packages/agent-pool-mcp/src/capabilities/admission.js';
import { OperationLedger } from '../../packages/agent-pool-mcp/src/operations/operation-ledger.js';
import { present, missing } from '../../packages/agent-pool-mcp/src/operations/host-signals.js';
import { resolveHostResourcesPolicy } from '../../packages/agent-pool-mcp/src/operations/profiles.js';
import { SlotLedger } from '../../packages/agent-pool-mcp/src/runner/slot-ledger.js';
import { tryFileLock } from '../../src/node/ops/file-lock.js';
import { verifyBrowserGateProof } from '../../src/node/browser/managed-playwright-gate.js';
import { browserSlotDirectory } from '../../src/node/browser/managed-playwright-borrow.js';
function createFixture({ admit, run, borrowedAdmission, operations: supplied, readTable } = {}) {
  let installRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'managed-leases-')));
  let held = new Set();
  let releases = [];
  let sequence = 0;
  let operations = {
    host: 'test-host',
    read: () => ({ operations: {} }),
    markRunning: async () => true,
    policy: () => ({ heartbeatMs: 1000 }),
    release: async (...args) => releases.push(args),
  };
  let leases = createManagedPlaywrightLeases({
    installRoot,
    operations: supplied ?? operations,
    borrowedAdmission,
    readTable: readTable ?? (() => ({ rows: new Map() })),
    tryFileLock: lockPath => {
      let release = tryFileLock(lockPath, { staleMs: Number.MAX_SAFE_INTEGER });
      if (!release) return null;
      held.add(lockPath);
      return () => {
        held.delete(lockPath);
        release();
      };
    },
    admit: admit ?? (async () => ({
      lease: {
        leaseId: `lease-${++sequence}`,
        holder: { token: `holder-${sequence}` },
      },
    })),
    run: run ?? (async ({ run: callback, abort }) => ({
      started: true,
      value: await callback(abort),
      stop: null,
    })),
  });
  return {
    leases,
    held,
    installRoot,
    releases,
    cleanup: () => fs.rmSync(installRoot, { recursive: true, force: true }),
  };
}
test('a verified gate reservation uses its enclosing operation without another admission', async () => {
  let checks = 0;
  let fixture = createFixture({
    borrowedAdmission: () => {
      checks++;
      return { leaseId: 'parent', directory: fixture.installRoot };
    },
    admit: () => assert.fail('the gate already owns browser capacity'),
    run: () => assert.fail('the gate owns the host operation lifecycle'),
  });
  try {
    let reservation = await fixture.leases.reserve();
    await reservation.run(async signal => assert.equal(signal.aborted, false));
    assert.equal(checks, 2);
    assert.equal(fixture.held.size, 0);
    assert.equal(fixture.releases.length, 0);
  } finally {
    await fixture.leases.closeAll();
    fixture.cleanup();
  }
});
test('a rejected gate handoff cannot fall back to unverified admission', async () => {
  let fixture = createFixture({
    borrowedAdmission: () => { throw new Error('gate ownership invalid'); },
    admit: () => assert.fail('invalid handoffs cannot launch'),
  });
  try {
    await assert.rejects(fixture.leases.reserve(), /gate ownership invalid/);
    assert.equal(fixture.held.size, 0);
  } finally {
    await fixture.leases.closeAll();
    fixture.cleanup();
  }
});
test('concurrent borrowers share one slot and cancellation leaves the owner intact', async () => {
  let first = createFixture({
    borrowedAdmission: () => ({ leaseId: 'parent', directory: first.installRoot }),
    admit: () => assert.fail('borrowers cannot request another host lease'),
  });
  let second = createFixture({
    borrowedAdmission: () => ({ leaseId: 'parent', directory: first.installRoot }),
    admit: () => assert.fail('borrowers cannot request another host lease'),
  });
  let controller = new AbortController();
  let browser = new EventEmitter();
  browser.close = async () => { throw new Error('close failed'); };
  try {
    let owner = await first.leases.reserve();
    let ownerDone = owner.run(async signal => {
      await first.leases.track(browser, signal, 60_000).closed;
    });
    let queued = second.leases.reserve({ signal: controller.signal });
    controller.abort(new Error('queued cancellation'));
    await assert.rejects(queued, /cancelled|aborted/i);
    assert.equal(first.held.size, 1);
    assert.equal(second.held.size, 0);
    let shutdown = first.leases.closeAll();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(first.held.size, 1);
    browser.emit('disconnected');
    assert.match((await shutdown)[0].message, /close failed/);
    await ownerDone;
    let next = await second.leases.reserve();
    await next.run(async () => {});
    assert.equal(first.held.size, 0);
  } finally {
    browser.emit('disconnected');
    await first.leases.closeAll();
    await second.leases.closeAll();
    first.cleanup();
    second.cleanup();
  }
});
test('Agent Pool queues a second project and cancels it without releasing the first', async () => {
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-host-ledger-'));
  let row = { pid: process.pid, ppid: 1, pgid: process.pid, startedAt: Date.now() - 1000, name: 'node' };
  let readTable = () => ({ rows: new Map([[process.pid, row]]), readAt: Date.now() });
  let unknown = missing('fixture');
  let signals = {
    sampledAt: Date.now(),
    platform: process.platform,
    cpu: { count: 32, load1m: present(0, 'cores', 'fixture'), loadRatio1m: present(0, 'ratio', 'fixture') },
    memory: {
      totalMb: present(65536, 'MB', 'fixture'),
      availableMb: present(65536, 'MB', 'fixture'),
      pressureLevel: present(1, 'level', 'fixture'),
      compressorMb: unknown,
    },
    swap: { totalMb: unknown, usedMb: unknown, usedRatio: unknown, swapOutsPerSec: unknown },
    gpu: { utilizationPct: unknown },
    disk: { freeMb: present(65536, 'MB', 'fixture'), totalMb: unknown },
    missing: [],
  };
  let operations = new OperationLedger({
    ledger: new SlotLedger({ dir: root }),
    readTable,
    readSignals: () => signals,
    readPolicy: () => resolveHostResourcesPolicy({
      budgetPercent: 100,
      reserve: { cpu: 0, ramMb: 0, diskMb: 0 },
      lightLane: { cpu: 0, ramMb: 0 },
      rampMs: 0,
    }),
  });
  let options = { operations, readTable, admit: admitInline, run: runUnderLease };
  let first = createFixture(options);
  let second = createFixture(options);
  let controller = new AbortController();
  let finish;
  let running = new Promise(resolve => { finish = resolve; });
  let done;
  try {
    let owner = await first.leases.reserve({ project: 'project-a' });
    done = owner.run(() => running);
    let waiting = second.leases.reserve({ project: 'project-b', signal: controller.signal });
    let rejected = assert.rejects(waiting, /cancelled/);
    for (let attempt = 0; attempt < 100; attempt++) {
      if (Object.values(operations.read().operations).some(lease => lease.state === 'waiting')) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    let leases = Object.values(operations.read().operations);
    assert.equal(leases.filter(lease => lease.state === 'waiting').length, 1);
    assert.equal(leases.filter(lease => lease.state === 'running').length, 1);
    controller.abort(new Error('cancelled'));
    await rejected;
    assert.equal(Object.values(operations.read().operations)[0].project, 'project-a');
    finish();
    await done;
    assert.equal(Object.keys(operations.read().operations).length, 0);
  } finally {
    controller.abort();
    finish();
    await done;
    await first.leases.closeAll();
    await second.leases.closeAll();
    first.cleanup();
    second.cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('holds one host admission through the managed browser session across projects', async () => {
  let active = 0;
  let maximum = 0;
  let queue = [];
  let nextLease = 0;
  let admissions = 0;
  let projects = [];
  let fixture = createFixture({
    admit: async ({ labels, abort }) => {
      admissions += 1;
      projects.push(labels.project);
      if (active) {
        await new Promise((resolve, reject) => {
          let waiter = { resolve, reject, labels };
          queue.push(waiter);
          abort.addEventListener('abort', () => {
            queue = queue.filter(item => item !== waiter);
            reject(abort.reason);
          }, { once: true });
        });
      }
      active += 1;
      maximum = Math.max(maximum, active);
      return { lease: { leaseId: `lease-${++nextLease}`, labels } };
    },
    run: async ({ lease, run: callback, abort }) => {
      try {
        return { started: true, value: await callback(abort), stop: null };
      } finally {
        active -= 1;
        queue.shift()?.resolve();
      }
    },
  });
  let firstBrowser = new EventEmitter();
  let secondBrowser = new EventEmitter();
  firstBrowser.close = async () => firstBrowser.emit('disconnected');
  secondBrowser.close = async () => secondBrowser.emit('disconnected');
  try {
    let firstReservation = await fixture.leases.reserve({ project: 'project-a' });
    let firstSession;
    let firstDone = firstReservation.run(async signal => {
      firstSession = fixture.leases.track(firstBrowser, signal, 60_000);
      await firstSession.closed;
    });
    await new Promise(resolve => setImmediate(resolve));
    let secondAbort = new AbortController();
    let secondPromise = fixture.leases.reserve({
      project: 'project-b',
      signal: secondAbort.signal,
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(maximum, 1);
    secondAbort.abort(new DOMException('cancelled while queued', 'AbortError'));
    await assert.rejects(secondPromise, /cancelled while queued/);
    assert.equal(admissions, 2);
    assert.deepEqual(projects, ['project-a', 'project-b']);
    assert.equal(active, 1);
    assert.equal(secondBrowser.listenerCount('disconnected'), 0);
    await firstSession.close();
    await firstDone;
    assert.equal(maximum, 1);
    assert.equal(active, 0);
    assert.equal(fixture.held.size, 0);
  } finally {
    await fixture.leases.closeAll();
    fixture.cleanup();
  }
});
test('a failed host admission releases installation protection without retrying', async () => {
  let admissions = 0;
  let fixture = createFixture({
    admit: async () => {
      admissions += 1;
      throw new Error('host admission unavailable');
    },
  });
  try {
    await assert.rejects(fixture.leases.reserve(), /host admission unavailable/);
    assert.equal(admissions, 1);
    assert.equal(fixture.held.size, 0);
    assert.equal(fixture.leases.isInUse(), false);
  } finally {
    await fixture.leases.closeAll();
    fixture.cleanup();
  }
});
test('shutdown releases a granted reservation that has not started exactly once', async () => {
  let fixture = createFixture();
  await fixture.leases.reserve();
  try {
    assert.deepEqual(await fixture.leases.closeAll(), []);
    assert.equal(fixture.releases.length, 1);
    assert.equal(fixture.releases[0][0], 'lease-1');
    assert.equal(fixture.releases[0][2].token, 'holder-1');
    assert.equal(fixture.held.size, 0);
    assert.deepEqual(await fixture.leases.closeAll(), []);
    assert.equal(fixture.releases.length, 1);
  } finally {
    await fixture.leases.closeAll();
    fixture.cleanup();
  }
});
test('idle cleanup closes the owned browser once and releases its admission', async () => {
  let released = 0;
  let fixture = createFixture({
    run: async ({ run: callback, abort }) => {
      try {
        return { started: true, value: await callback(abort), stop: null };
      } finally {
        released += 1;
      }
    },
  });
  let browser = new EventEmitter();
  let closeCount = 0;
  browser.close = async () => {
    closeCount += 1;
    browser.emit('disconnected');
  };
  try {
    let reservation = await fixture.leases.reserve({ idleTimeoutMs: 5 });
    await reservation.run(async signal => {
      await fixture.leases.track(browser, signal, 5).closed;
    });
    assert.equal(closeCount, 1);
    assert.equal(released, 1);
    assert.equal(fixture.leases.isInUse(), false);
  } finally {
    await fixture.leases.closeAll();
    fixture.cleanup();
  }
});
test('caller cancellation closes an active browser once and completes its operation', async () => {
  let released = 0;
  let fixture = createFixture({
    run: async ({ run: callback, abort }) => {
      try {
        return { started: true, value: await callback(abort), stop: null };
      } finally {
        released += 1;
      }
    },
  });
  let browser = new EventEmitter();
  let closes = 0;
  browser.close = async () => {
    closes += 1;
    browser.emit('disconnected');
  };
  let controller = new AbortController();
  let session;
  try {
    let reservation = await fixture.leases.reserve({ signal: controller.signal });
    let completed = reservation.run(async signal => {
      session = fixture.leases.track(browser, signal, 60_000);
      await session.closed;
    });
    controller.abort(new DOMException('caller cancelled', 'AbortError'));
    await completed;
    assert.equal(session.signal.aborted, true);
    assert.equal(closes, 1);
    assert.equal(released, 1);
    assert.equal(fixture.leases.isInUse(), false);
  } finally {
    await fixture.leases.closeAll();
    fixture.cleanup();
  }
});
test('shutdown closes only this manager’s browser and leaves another session untouched', async () => {
  let first = createFixture();
  let second = createFixture();
  let firstBrowser = new EventEmitter();
  let secondBrowser = new EventEmitter();
  let closes = [0, 0];
  firstBrowser.close = async () => {
    closes[0] += 1;
    firstBrowser.emit('disconnected');
  };
  secondBrowser.close = async () => {
    closes[1] += 1;
    secondBrowser.emit('disconnected');
  };
  let firstReservation = await first.leases.reserve();
  let secondReservation = await second.leases.reserve();
  let firstDone = firstReservation.run(async signal => {
    await first.leases.track(firstBrowser, signal, 60_000).closed;
  });
  let secondDone = secondReservation.run(async signal => {
    await second.leases.track(secondBrowser, signal, 60_000).closed;
  });
  try {
    await first.leases.closeAll();
    await firstDone;
    assert.deepEqual(closes, [1, 0]);
    assert.equal(second.leases.isInUse(), true);
    await second.leases.closeAll();
    await secondDone;
    assert.deepEqual(closes, [1, 1]);
  } finally {
    await first.leases.closeAll();
    await second.leases.closeAll();
    first.cleanup();
    second.cleanup();
  }
});
test('failed close times out concurrent shutdowns and retains ownership until disconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fixture = createFixture({ run: runUnderLease });
  let released = () => fixture.releases.map(([id, , holder]) => [id, holder.token]);
  let browser = new EventEmitter();
  browser.close = async () => { throw new Error('controlled close failure'); };
  let other = new EventEmitter();
  other.close = t.mock.fn(async () => other.emit('disconnected'));
  let second = await fixture.leases.reserve();
  let secondDone = second.run(async signal => fixture.leases.track(other, signal, 60_000).closed);
  let reservation = await fixture.leases.reserve();
  let runDone = reservation.run(async signal => fixture.leases.track(browser, signal, 60_000).closed);
  try {
    await new Promise(resolve => setImmediate(resolve));
    let shutdown = fixture.leases.closeAll();
    let concurrent = fixture.leases.closeAll();
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(5_000);
    let failures = await shutdown;
    assert.match(failures[0].message, /controlled close failure/);
    assert.equal(failures[1].code, 'MANAGED_BROWSER_CLEANUP_TIMEOUT');
    assert.deepEqual(await concurrent, failures);
    assert.equal(fixture.leases.isInUse(), true);
    assert.equal(fixture.held.size, 1);
    assert.equal(fs.existsSync([...fixture.held][0]), true);
    assert.deepEqual(released(), [['lease-1', 'holder-1']]);
    browser.emit('disconnected');
    await Promise.all([runDone, secondDone]);
    assert.deepEqual(released(), [['lease-1', 'holder-1'], ['lease-2', 'holder-2']]);
    assert.equal(other.close.mock.callCount(), 1);
    assert.equal(fixture.leases.isInUse(), false);
    assert.equal(fixture.held.size, 0);
  } finally {
    browser.emit('disconnected');
    await fixture.leases.closeAll();
    fixture.cleanup();
  }
});
test('a gate proof requires a live ancestor and the same active browser operation', () => {
  let gate = { pid: 22, startedAt: 10000, name: 'node' };
  let rows = new Map([
    [11, { pid: 11, ppid: 1, pgid: 11, startedAt: 9000, name: 'node' }],
    [22, { ...gate, ppid: 11, pgid: 11 }],
    [33, { pid: 33, ppid: 22, pgid: 11, startedAt: 11000, name: 'node' }],
  ]);
  let operations = {
    parent: {
      leaseId: 'parent',
      state: 'running',
      host: 'test-host',
      profile: 'browser',
      label: 'test gate browser',
      vector: { exclusive: ['browser:shared'] },
      process: { rootPid: 11, pgid: 11, startedAt: 9000, name: 'node' },
    },
  };
  let directory = browserSlotDirectory();
  let holder = {
    pid: 22,
    host: 'test-host',
    browserGate: {
      leaseId: 'parent',
      identity: gate,
      slotDirectory: directory,
    },
  };
  let evidence = {
    holder,
    operations,
    table: { rows },
    pid: 33,
    host: 'test-host',
  };
  assert.deepEqual(verifyBrowserGateProof({ gate, leaseId: 'parent' }, evidence), {
    leaseId: 'parent',
    directory,
  });
  let otherDirectory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'other-browser-slot-')));
  try {
    holder.browserGate.slotDirectory = otherDirectory;
    assert.throws(
      () => verifyBrowserGateProof({ gate, leaseId: 'parent' }, evidence),
      /canonical browser slot directory/,
    );
  } finally {
    holder.browserGate.slotDirectory = directory;
    fs.rmSync(otherDirectory, { recursive: true, force: true });
  }
  assert.throws(() => verifyBrowserGateProof({ gate, leaseId: 'foreign' }, evidence), /does not attest/);
  assert.throws(() => verifyBrowserGateProof({ gate, leaseId: 'parent' }, {
    ...evidence, pid: 11,
  }), /no longer the caller/);
});
