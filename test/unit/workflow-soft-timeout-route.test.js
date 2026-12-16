import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  completeTask,
  createTask,
  removeTask,
  setNotifyCallback,
  setTaskPid,
  updateTaskResult,
} from '../../packages/agent-pool-mcp/src/tools/results.js';
import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { closeTestBoard, openTestBoard, plantCard } from './support/workflow-board-fixture.js';

const TASK_RECORD_TTL_MS = 10 * 60 * 1000;
const DEAD_PID = 999999;

// The Portal learns a soft timeout only through the notification Agent Pool sends and the stored task record the router
// writes from it. These tests run that real path, not a planted runtime-task map.
describe('a soft-timed-out Agent Pool task through the task router and the board reconcile', () => {
  let tmpDir;
  let board;
  let router;
  let notifications;
  let taskSeq;

  function notify(taskId, type, data) {
    notifications.push({ taskId, type, data });
  }

  function lastNotice(taskId, type) {
    return notifications.filter(item => item.taskId === taskId && item.type === type).at(-1);
  }

  function routeNotice(notice) {
    router.route({
      params: {
        taskId: notice.taskId,
        type: notice.type,
        data: notice.data,
      },
    });
  }

  function startPoolTask(taskId, pid) {
    createTask(taskId, 'slow prompt', null, 'plan', tmpDir, 'reviewer', null, null, null, null, 'review', {
      provider: 'opencode',
      model: 'deepseek/deepseek-v4-pro',
    });
    setTaskPid(taskId, pid);
  }

  function plantRunOn(taskId) {
    let cardId = `card-${taskId}`;
    plantCard(board.service, cardId, 'in-progress');
    board.sg.commit([
      {
        op: 'set',
        path: `workflowRuns/run-${taskId}`,
        value: {
          schema: 'workflow-run/v1',
          id: `run-${taskId}`,
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId,
          status: 'running',
          taskIds: [
            taskId,
          ],
          startedAt: 950,
          updatedAt: 960,
        },
      },
    ], 'test:plant-soft-run');
    return `run-${taskId}`;
  }

  function reconcile() {
    return board.service.reconcileWorkflowRuntimeTasks({
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
    }, undefined, {
      drive: true,
    });
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soft-timeout-route-'));
    board = openTestBoard(tmpDir);
    router = new TaskRouter({
      stateGraph: board.sg,
      chatWsServer: {
        taskChatMap: new Map(),
        chatSubscriptions: new Map(),
      },
      broadcastMonitor() {},
    });
    notifications = [];
    taskSeq = 0;
    setNotifyCallback(notify);
  });

  afterEach(async () => {
    setNotifyCallback(null);
    mock.timers.reset();
    for (let index = 1; index <= taskSeq; index += 1) removeTask(`soft-route-${index}`);
    await closeTestBoard(board, tmpDir);
  });

  it('keeps the run in flight with its named wait while the worker lives, then completes on the late result', async () => {
    let taskId = `soft-route-${++taskSeq}`;
    startPoolTask(taskId, process.pid);
    let runId = plantRunOn(taskId);
    completeTask(taskId, {
      exitCode: 0,
      response: 'Partial response',
      softTimeout: true,
      timeoutSeconds: 600,
    });
    routeNotice(lastNotice(taskId, 'done'));

    await reconcile();

    let waiting = board.sg.get(`workflowRuns/${runId}`);
    assert.equal(waiting.status, 'running', 'a live worker keeps the run in flight');
    assert.equal(waiting.liveWorkerWait?.reason, 'waiting_live_worker');
    assert.equal(waiting.liveWorkerWait?.pid, process.pid);

    updateTaskResult(taskId, {
      exitCode: 0,
      response: 'Final response',
    });
    routeNotice(lastNotice(taskId, 'done'));

    await reconcile();

    let finished = board.sg.get(`workflowRuns/${runId}`);
    assert.equal(finished.status, 'completed', 'the late result completes the run');
    assert.equal(finished.liveWorkerWait ?? null, null);
  });

  it('keeps a soft-timed-out task record past the record TTL while its worker lives', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    let taskId = `soft-route-${++taskSeq}`;
    startPoolTask(taskId, process.pid);
    completeTask(taskId, {
      exitCode: 0,
      response: 'Partial response',
      softTimeout: true,
      timeoutSeconds: 600,
    });
    routeNotice(lastNotice(taskId, 'done'));

    mock.timers.tick(TASK_RECORD_TTL_MS + 1000);

    assert.notEqual(board.sg.get(`tasks/${taskId}`), undefined, 'the live worker keeps its record');
  });

  it('removes a soft-timed-out task record once its worker process is gone', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    let taskId = `soft-route-${++taskSeq}`;
    startPoolTask(taskId, DEAD_PID);
    completeTask(taskId, {
      exitCode: 0,
      response: 'Partial response',
      softTimeout: true,
      timeoutSeconds: 600,
    });
    routeNotice(lastNotice(taskId, 'done'));

    mock.timers.tick(TASK_RECORD_TTL_MS + 1000);

    assert.equal(board.sg.get(`tasks/${taskId}`), undefined, 'a dead worker leaves no record behind');
  });
});
