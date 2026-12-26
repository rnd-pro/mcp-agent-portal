import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { closeTestBoard, openTestBoard, plantCard } from './support/workflow-board-fixture.js';

// After a delegate soft timeout Agent Pool keeps the task running until its one final result. The run stays in flight with
// a named live-worker wait and ends as that result says.
describe('a run whose delegate soft timeout left a live worker', () => {
  let tmpDir;
  let board;

  function plantRunningCard(id) {
    plantCard(board.service, id, 'in-progress');
    board.sg.commit([
      {
        op: 'set',
        path: `workflowRuns/run-${id}`,
        value: {
          schema: 'workflow-run/v1',
          id: `run-${id}`,
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId: id,
          status: 'running',
          taskIds: [
            `task-${id}`,
          ],
          startedAt: 950,
          updatedAt: 960,
        },
      },
    ], 'test:plant-running-card');
  }

  function reconcileWith(id, task) {
    let runtimeTasks = new Map([
      [
        `task-${id}`,
        {
          id: `task-${id}`,
          ...task,
        },
      ],
    ]);
    return board.service.reconcileWorkflowRuntimeTasks({
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
    }, runtimeTasks, {
      drive: true,
    });
  }

  function runOf(id) {
    return board.sg.get(`workflowRuns/run-${id}`);
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soft-timeout-run-'));
    board = openTestBoard(tmpDir);
  });

  afterEach(async () => {
    await closeTestBoard(board, tmpDir);
  });

  it('keeps the run running and names the live-worker wait while the soft-timed-out process runs', async () => {
    let id = 'soft-live';
    plantRunningCard(id);

    await reconcileWith(id, {
      status: 'running',
      softTimeout: true,
      pid: process.pid,
      lastEventAt: 995,
    });

    let run = runOf(id);
    assert.equal(run.status, 'running', 'a live worker keeps the run in flight');
    assert.equal(run.liveWorkerWait?.reason, 'waiting_live_worker');
    assert.equal(run.liveWorkerWait?.pid, process.pid);
    assert.equal(run.completedAt, null);
  });

  it('completes the run normally when the late result replaces the soft timeout', async () => {
    let id = 'soft-late';
    plantRunningCard(id);
    await reconcileWith(id, {
      status: 'running',
      softTimeout: true,
      pid: process.pid,
    });

    await reconcileWith(id, {
      status: 'done',
      softTimeout: false,
      pid: null,
      completedAt: 1100,
    });

    let run = runOf(id);
    assert.equal(run.status, 'completed');
    assert.equal(run.liveWorkerWait, null);
  });

  it('waits for the final result after the exit of the process, also for an audit', async () => {
    for (let stage of ['execute', 'audit']) {
      let id = `soft-exited-${stage}`;
      plantRunningCard(id);
      board.sg.set(`workflowRuns/run-${id}`, {
        ...runOf(id),
        roleRouting: {
          stage,
        },
      });
      let provisional = {
        status: 'running',
        softTimeout: true,
        pid: 999999,
        lastEventAt: board.clock.now,
      };
      await reconcileWith(id, provisional);
      board.clock.now += 61_000;
      await reconcileWith(id, provisional);
      assert.equal(runOf(id).status, 'running', 'the output of the process can still be open');

      await reconcileWith(id, {
        status: 'error',
        error: 'exit code 1',
        softTimeout: false,
        pid: null,
        completedAt: board.clock.now,
      });
      assert.equal(runOf(id).status, 'error');
    }
  });

  it('completes no run on the partial answer an earlier Agent Pool settled as done', async () => {
    let id = 'soft-settled';
    plantRunningCard(id);
    await reconcileWith(id, {
      status: 'done',
      softTimeout: true,
      pid: 999999,
      completedAt: 990,
    });
    assert.equal(runOf(id).status, 'error');
  });
});

describe('a streaming worker with a frozen update stamp', () => {
  let tmpDir;
  let board;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frozen-update-stamp-'));
    board = openTestBoard(tmpDir);
  });

  afterEach(async () => {
    await closeTestBoard(board, tmpDir);
  });

  it('is not judged idle while its last event stays fresh', async () => {
    let id = 'frozen-update';
    plantCard(board.service, id, 'in-progress');
    board.sg.commit([
      {
        op: 'set',
        path: `workflowRuns/run-${id}`,
        value: {
          schema: 'workflow-run/v1',
          id: `run-${id}`,
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId: id,
          status: 'running',
          taskIds: [
            `task-${id}`,
          ],
          startedAt: 950,
          updatedAt: 960,
        },
      },
    ], 'test:plant-frozen-run');
    board.clock.now = 172800000;
    let runtimeTasks = new Map([
      [
        `task-${id}`,
        {
          id: `task-${id}`,
          status: 'running',
          updatedAt: 1000,
          lastEventAt: 172799000,
        },
      ],
    ]);

    await board.service.reconcileWorkflowRuntimeTasks({
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
    }, runtimeTasks, {
      drive: true,
    });

    let run = board.sg.get(`workflowRuns/run-${id}`);
    assert.equal(run.status, 'running', 'a streaming worker is not ended as quiet');
    assert.equal(run.lostReason ?? null, null);
  });
});
