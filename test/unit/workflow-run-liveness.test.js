import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runCeilingSeconds } from '../../packages/agent-pool-mcp/src/runner/config.js';
import {
  WORKER_ALIVE,
  WORKER_EXITED,
  WORKER_UNKNOWN,
  hasLiveWorker,
  isStaleAuditRefusal,
  liveWorkerCeilingMs,
  runWorkerState,
  taskWorkerPids,
  taskWorkerState,
} from '../../src/node/workflow-run-liveness.js';

const LIVE_PIDS = new Set([
  4242,
  4343,
]);
const isAlive = pid => LIVE_PIDS.has(pid);

describe('workflow run liveness', () => {
  it('reports a task alive when its own pid or a tracked child runs', () => {
    assert.equal(taskWorkerState({
      pid: 4242,
    }, isAlive), WORKER_ALIVE);
    assert.equal(taskWorkerState({
      pid: 1,
      trackedChildren: [
        {
          pid: 4343,
        },
      ],
    }, isAlive), WORKER_ALIVE);
  });

  it('reports a task exited when every reported pid is gone, and unknown when it reports none', () => {
    assert.equal(taskWorkerState({
      pid: 7,
    }, isAlive), WORKER_EXITED);
    assert.equal(taskWorkerState({
      trackedChildren: [
        {
          pid: 7,
        },
      ],
    }, isAlive), WORKER_EXITED);
    assert.equal(taskWorkerState({}, isAlive), WORKER_UNKNOWN);
  });

  it('keeps only positive integer pids', () => {
    assert.deepEqual(taskWorkerPids({
      pid: 0,
      trackedChildren: [
        {
          pid: 9,
        },
        {
          pid: 9,
        },
        {
          pid: '3',
        },
      ],
    }), [
      9,
    ]);
  });

  it('reads a run through its tasks in a map or an object', () => {
    let run = {
      taskIds: [
        'a',
        'b',
      ],
    };
    assert.equal(runWorkerState(run, new Map([
      [
        'a',
        {
          pid: 4242,
        },
      ],
      [
        'b',
        {
          pid: 7,
        },
      ],
    ]), isAlive), WORKER_ALIVE);
    assert.equal(runWorkerState(run, {
      a: {
        pid: 7,
      },
      b: {
        pid: 8,
      },
    }, isAlive), WORKER_EXITED);
    assert.equal(runWorkerState(run, new Map(), isAlive), WORKER_UNKNOWN);
  });

  it('finds a live worker among the runs of a card', () => {
    let runs = [
      {
        taskIds: [
          'old',
        ],
      },
      {
        taskIds: [
          'new',
        ],
      },
    ];
    let tasks = new Map([
      [
        'old',
        {
          pid: 7,
        },
      ],
      [
        'new',
        {
          pid: 4343,
        },
      ],
    ]);
    assert.equal(hasLiveWorker(runs, tasks, isAlive), true);
    assert.equal(hasLiveWorker(runs.slice(0, 1), tasks, isAlive), false);
  });

  it('recognises only the audit refusal as a re-audit need, not the approval refusal', () => {
    assert.equal(isStaleAuditRefusal('commit_review refused: the artifacts changed after the audit (a -> b)'), true);
    assert.equal(isStaleAuditRefusal('the artifacts changed after the approval (a -> b); revalidate before commit'), false);
    assert.equal(isStaleAuditRefusal('the worker needs a permission to push'), false);
    assert.equal(isStaleAuditRefusal(null), false);
  });

  it('derives a live worker ceiling from the route hard limit, the multiplier and the freshness window', () => {
    let freshnessMs = 600_000;
    let run = {
      routing: {
        limits: {
          hardSeconds: 600,
        },
      },
    };
    assert.equal(liveWorkerCeilingMs(run, freshnessMs), runCeilingSeconds(600) * 1000 + freshnessMs);
    assert.equal(liveWorkerCeilingMs({
      routing: null,
    }, freshnessMs), null);
    assert.equal(liveWorkerCeilingMs({
      routing: {
        limits: {},
      },
    }, freshnessMs), null);
  });
});
