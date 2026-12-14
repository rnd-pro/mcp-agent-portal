// The release-gate suite runs under an Agent Pool operation lease (`agent-pool op run`): its result keeps
// the TAP verdict, carries the lease times, and the lease is recorded in the host ledger's history.
// Fixture projects run a one-line node script; host metrics are injected (no real host load decides).
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { probeReleaseTests } from '../../src/node/workflow-board-probes.js';
import { readHistory } from '../../packages/agent-pool-mcp/src/operations/operation-records.js';
import { getSlotLedger } from '../../packages/agent-pool-mcp/src/runner/slot-ledger.js';

process.env.AGENT_POOL_INJECTED_SIGNALS = JSON.stringify({
  cpuCount: 14,
  load1m: 0,
  totalMb: 24576,
  availableMb: 20000,
  pressureLevel: 1,
  swapTotalMb: 7168,
  swapUsedMb: 100,
  gpuUtilizationPct: 0,
  diskFreeMb: 100_000,
});

function project(script) {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gate-op-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'fixture',
    scripts: {
      'test:unit': script,
    },
  }));
  return dir;
}

describe('release gate through an operation lease', () => {
  let dir;
  beforeEach(() => {
    dir = null;
  });
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('passes a green suite and records the lease with separate times', async () => {
    dir = project(`node -e "console.log('# pass 3'); console.log('# fail 0')"`);
    let result = await probeReleaseTests(dir);
    assert.equal(result.available, true);
    assert.equal(result.passed, true);
    assert.equal(result.passing, 3);
    assert.equal(result.operation.exitReason, 'success');
    assert.ok(Number.isFinite(result.operation.queueMs));
    assert.ok(Number.isFinite(result.operation.execMs));
    assert.ok(Number.isFinite(result.operation.cleanupMs));
    let entry = readHistory(getSlotLedger().dir).find(item => item.leaseId === result.operation.leaseId);
    assert.equal(entry.profile, 'heavy-test');
    assert.equal(entry.label, 'release gate test:unit');
    assert.equal(entry.project, path.basename(dir));
  });

  it('runs the suite in the Isolated mode of its test profile, recorded with the lease', async () => {
    dir = project(`node -e "console.log('# pass 1'); console.log('home ' + process.env.HOME); console.log('root ' + process.env.TEST_ISOLATION_ROOT)"`);
    let result = await probeReleaseTests(dir);
    assert.equal(result.passed, true);
    assert.equal(result.operation.isolation.required, 'isolated');
    assert.equal(result.operation.isolation.effective, 'isolated');
    assert.deepEqual(result.operation.isolation.why, ['profile', 'test']);
    let entry = readHistory(getSlotLedger().dir).find(item => item.leaseId === result.operation.leaseId);
    assert.equal(entry.isolation.effective, 'isolated');
  });

  it('fails closed on a red suite and names the failing tests', async () => {
    dir = project(`node -e "console.log('not ok 1 - broken thing'); console.log('# fail 1'); process.exit(1)"`);
    let result = await probeReleaseTests(dir);
    assert.equal(result.available, true);
    assert.equal(result.passed, false);
    assert.equal(result.failing, 1);
    assert.deepEqual(result.failingNames, ['broken thing']);
    assert.equal(result.timedOut, false);
    assert.equal(result.operation.exitReason, 'failed');
  });
});
