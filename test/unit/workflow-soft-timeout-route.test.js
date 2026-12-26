import { afterEach, beforeEach, describe, it } from 'node:test';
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

// The Portal learns the end of a task only through the notification Agent Pool sends and the stored task record the router
// writes from it. This test runs that real path, not a planted runtime-task map.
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
    for (let index = 1; index <= taskSeq; index += 1) removeTask(`soft-route-${index}`);
    await closeTestBoard(board, tmpDir);
  });

  it('keeps the run in flight after the soft timeout, and completes it on the one final result', async () => {
    let taskId = `soft-route-${++taskSeq}`;
    startPoolTask(taskId, process.pid);
    let runId = plantRunOn(taskId);
    board.sg.set(`tasks/${taskId}`, {
      id: taskId,
      status: 'running',
      pid: process.pid,
      updatedAt: board.clock.now,
    }, 'test:started');
    completeTask(taskId, {
      exitCode: 0,
      response: 'Partial response',
      softTimeout: true,
      timeoutSeconds: 600,
    });
    assert.equal(lastNotice(taskId, 'done'), undefined, 'the partial answer ends nothing');
    await reconcile();
    assert.equal(board.sg.get(`workflowRuns/${runId}`).status, 'running');

    updateTaskResult(taskId, {
      exitCode: 0,
      response: 'Final response',
    });
    routeNotice(lastNotice(taskId, 'done'));
    await reconcile();
    assert.equal(notifications.filter(item => item.taskId === taskId && item.type === 'done').length, 1);
    assert.equal(board.sg.get(`workflowRuns/${runId}`).status, 'completed');
  });
});
