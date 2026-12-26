import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { closeTestBoard, openTestBoard, plantCard } from './support/workflow-board-fixture.js';

// A delegate soft timeout settles the Agent Pool task as done while its worker process still runs. The run stays in
// flight with a named live-worker wait until the late result arrives; it then completes normally.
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
      status: 'done',
      softTimeout: true,
      pid: process.pid,
      completedAt: 990,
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
      status: 'done',
      softTimeout: true,
      pid: process.pid,
      completedAt: 990,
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

  it('takes the failure that follows the exit of the process, not the provisional end', async () => {
    let id = 'soft-failed-late';
    plantRunningCard(id);
    let provisional = {
      status: 'done',
      softTimeout: true,
      pid: 999999,
      completedAt: 990,
    };
    await reconcileWith(id, provisional);
    board.clock.now += 5_000;
    await reconcileWith(id, provisional);
    assert.equal(runOf(id).status, 'running', 'the late result can still arrive');

    await reconcileWith(id, {
      status: 'error',
      error: 'exit code 1',
      softTimeout: false,
      pid: null,
      completedAt: board.clock.now,
    });
    assert.equal(runOf(id).status, 'error');
  });

  it('never completes an audit that has no final result', async () => {
    let id = 'soft-audit';
    plantRunningCard(id);
    board.sg.set(`workflowRuns/run-${id}`, {
      ...runOf(id),
      roleRouting: {
        stage: 'audit',
      },
    });
    let provisional = {
      status: 'done',
      softTimeout: true,
      pid: 999999,
      completedAt: 990,
    };
    await reconcileWith(id, provisional);
    board.clock.now += 61_000;
    await reconcileWith(id, provisional);
    assert.equal(runOf(id).status, 'error');
  });

  it('completes a soft-timed-out run whose worker process exited a while ago without a late result', async () => {
    let id = 'soft-exited';
    plantRunningCard(id);
    let provisional = {
      status: 'done',
      softTimeout: true,
      pid: 999999,
      completedAt: 990,
    };
    await reconcileWith(id, provisional);
    board.clock.now += 61_000;
    await reconcileWith(id, provisional);

    let run = runOf(id);
    assert.equal(run.status, 'completed');
    assert.equal(run.liveWorkerWait, null);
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
