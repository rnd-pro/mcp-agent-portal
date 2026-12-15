import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import { createProcessWatchdog, describeRunLimit, runLimitRecord } from '../../packages/agent-pool-mcp/src/runner/timeout-manager.js';
import { runCeilingSeconds } from '../../packages/agent-pool-mcp/src/runner/config.js';
import { awaitVerdict } from '../../packages/agent-pool-mcp/src/tools/consult.js';

const SECOND = 1000;
const SOFT_MS = 600 * SECOND;
const PID = 4242;
const CONFIG = {
  limits: {
    hardTimeoutMultiplier: 2,
    hardTimeoutMax: 1200,
  },
};

describe('run limit of a process: inactivity with a recorded ceiling', () => {
  let kills;
  let child;
  let watchdog;

  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    kills = [];
    mock.method(process, 'kill', (pid, signal) => {
      kills.push({ pid, signal });
      return true;
    });
    child = { pid: PID, exitCode: null };
  });

  afterEach(() => {
    watchdog?.stop();
    watchdog = null;
    mock.timers.reset();
    mock.restoreAll();
  });

  function advance(ms, { kickEvery = null } = {}) {
    for (let elapsed = SECOND; elapsed <= ms; elapsed += SECOND) {
      mock.timers.tick(SECOND);
      if (kickEvery && elapsed % kickEvery === 0) watchdog.kick();
    }
  }

  function sigterms() {
    return kills.filter(item => item.signal === 'SIGTERM');
  }

  it('does not stop a run that keeps producing output past its hard limit', () => {
    watchdog = createProcessWatchdog(SOFT_MS, () => {}, CONFIG, child);

    advance(2000 * SECOND, { kickEvery: 500 * SECOND });

    assert.deepEqual(kills, []);
    assert.equal(watchdog.stopped, null);
  });

  it('stops a run that is quiet for its hard limit and records the reason', () => {
    watchdog = createProcessWatchdog(SOFT_MS, () => {}, CONFIG, child);

    advance(1300 * SECOND);

    assert.deepEqual(sigterms(), [{ pid: -PID, signal: 'SIGTERM' }]);
    assert.deepEqual(watchdog.stopped, {
      reason: 'inactivity',
      limitSeconds: 1200,
      elapsedSeconds: 1200,
    });
    assert.deepEqual(runLimitRecord(watchdog), { stopped: watchdog.stopped });
    assert.match(describeRunLimit(watchdog.stopped), /stopped after 1200s without output/);
  });

  it('stops a run that still produces output at the ceiling, twice the hard limit', () => {
    watchdog = createProcessWatchdog(SOFT_MS, () => {}, CONFIG, child);

    advance(2500 * SECOND, { kickEvery: 300 * SECOND });

    assert.deepEqual(sigterms(), [{ pid: -PID, signal: 'SIGTERM' }]);
    assert.deepEqual(watchdog.stopped, {
      reason: 'ceiling',
      limitSeconds: 2400,
      elapsedSeconds: 2400,
    });
    assert.match(describeRunLimit(watchdog.stopped), /stopped at its 2400s ceiling after 2400s/);
  });

  it('keeps the soft limit separate: the caller gets the partial answer and the run goes on', () => {
    let softFired = 0;
    watchdog = createProcessWatchdog(SOFT_MS, () => { softFired += 1; }, CONFIG, child);

    advance(700 * SECOND);

    assert.equal(softFired, 1);
    assert.deepEqual(kills, []);
    assert.equal(runLimitRecord(watchdog).stopped, undefined);
  });
});

describe('consultation waits end at the run ceiling, not at the hard limit', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  });

  afterEach(() => {
    mock.timers.reset();
  });

  it('the ceiling is the hard limit times the multiplier', () => {
    assert.equal(runCeilingSeconds(1200, { limits: { hardTimeoutMultiplier: 2 } }), 2400);
  });

  it('a peer still producing output is waited for past the hard limit, up to the ceiling', async () => {
    let answered = false;
    awaitVerdict(new Promise(() => {}), Promise.resolve(true), 'consult-task', null, runCeilingSeconds(1200, { limits: { hardTimeoutMultiplier: 2 } }))
      .then(() => { answered = true; }, () => { answered = true; });
    await new Promise(resolve => setImmediate(resolve));
    mock.timers.tick(1300 * SECOND);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(answered, false, 'the wait is not over at the hard limit');
    mock.timers.tick(1200 * SECOND);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(answered, true, 'the wait ends at the ceiling plus its margin');
  });
});
