import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  LIVE_WORKER_WAIT_REASON,
  softTimeoutLiveWait,
  taskActivityTimestamp,
} from '../../src/node/workflow-run-liveness.js';

const LIVE_PID = 4242;
const isAlive = pid => pid === LIVE_PID;

describe('task activity timestamp', () => {
  it('reads the newest of update, last event and completion, so a streaming worker is not judged idle', () => {
    assert.equal(taskActivityTimestamp({
      updatedAt: 1000,
      lastEventAt: 5000,
      completedAt: null,
    }), 5000);
    assert.equal(taskActivityTimestamp({
      updatedAt: 1000,
      lastEventAt: 2000,
      completedAt: 3000,
    }), 3000);
  });

  it('falls back to the start time when no activity stamp is set', () => {
    assert.equal(taskActivityTimestamp({
      startedAt: 700,
    }), 700);
    assert.equal(taskActivityTimestamp({}), null);
  });
});

describe('soft-timeout live wait', () => {
  it('names the wait with the pid while a soft-timed-out worker still runs', () => {
    let run = {
      taskIds: [
        't1',
      ],
    };
    let tasks = new Map([
      [
        't1',
        {
          id: 't1',
          status: 'done',
          softTimeout: true,
          pid: LIVE_PID,
          completedAt: 900,
        },
      ],
    ]);

    assert.deepEqual(softTimeoutLiveWait(run, tasks, isAlive), {
      reason: LIVE_WORKER_WAIT_REASON,
      pid: LIVE_PID,
      taskId: 't1',
      since: 900,
    });
    assert.equal(LIVE_WORKER_WAIT_REASON, 'waiting_live_worker');
  });

  it('records no wait once the worker has exited', () => {
    let run = {
      taskIds: [
        't1',
      ],
    };
    let tasks = new Map([
      [
        't1',
        {
          id: 't1',
          status: 'done',
          softTimeout: true,
          pid: 7,
          completedAt: 900,
        },
      ],
    ]);

    assert.equal(softTimeoutLiveWait(run, tasks, isAlive), null);
  });

  it('records no wait for a task whose late result already replaced the soft timeout', () => {
    let run = {
      taskIds: [
        't1',
      ],
    };
    let tasks = new Map([
      [
        't1',
        {
          id: 't1',
          status: 'done',
          softTimeout: false,
          pid: LIVE_PID,
          completedAt: 900,
        },
      ],
    ]);

    assert.equal(softTimeoutLiveWait(run, tasks, isAlive), null);
  });
});
