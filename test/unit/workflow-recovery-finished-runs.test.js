import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { closeTestBoard, openTestBoard, plantCard } from './support/workflow-board-fixture.js';

// Agent Pool purges the tasks of finished runs. Only a task of a run still in flight can be lost, so a purged task of
// a finished run neither raises needs_audit nor starts a run.
describe('recovery flags after Agent Pool purges finished tasks', () => {
  let tmpDir;
  let board;

  function plantCardWithRun(id, run) {
    plantCard(board.service, id, 'in-progress');
    board.sg.commit([
      {
        op: 'set',
        path: `workflowRuns/${run.id}`,
        value: {
          schema: 'workflow-run/v1',
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId: id,
          startedAt: 950,
          updatedAt: 960,
          ...run,
        },
      },
    ], 'test:plant-card-with-run');
  }

  function runsOf(id) {
    return Object.values(board.sg.get('workflowRuns') ?? {}).filter(run => run.cardId === id);
  }

  function reconcile() {
    return board.service.reconcileWorkflowRecovery({
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
    }, {});
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-finished-runs-'));
    board = openTestBoard(tmpDir);
  });

  afterEach(async () => {
    await closeTestBoard(board, tmpDir);
  });

  it('raises no recovery flag and starts no run for a finished run whose task was purged', async () => {
    let id = 'finished-purged';
    plantCardWithRun(id, {
      id: `run-${id}`,
      status: 'completed',
      taskIds: [
        `task-${id}`,
      ],
      completedAt: 960,
    });
    let runsBefore = runsOf(id).length;

    await reconcile();

    let card = board.service.getCard(id);
    assert.equal(card.recoveryFlags.includes('needs_audit'), false, 'a missing task of a finished run is ignored');
    assert.equal(runsOf(id).length, runsBefore, 'no new run starts');
  });

  it('still raises needs_audit when a run in flight has lost its task', async () => {
    let id = 'running-lost';
    plantCardWithRun(id, {
      id: `run-${id}`,
      status: 'running',
      taskIds: [
        `task-${id}`,
      ],
    });

    await reconcile();

    assert.equal(board.service.getCard(id).recoveryFlags.includes('needs_audit'), true);
  });
});
