import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { createBoardDispatcher } from '../../src/node/tracker-queue/board-dispatcher.js';
import { cardMetaChips } from '../../web/panels/WorkflowBoard/workflow-card-presentation.js';

function taskOf(taskId, fields = {}) {
  return {
    taskId,
    title: `Task ${taskId}`,
    description: '',
    status: 'New',
    fields,
  };
}

describe('tracker Task # column on the workflow board', () => {
  let tmpDir;
  let sg;
  let service;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-task-number-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    let now = 1000;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${now++}`,
      projectRoot: tmpDir,
    });
    service.ensureBoard(DEFAULT_WORKFLOW_BOARD_ID);
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('stores the Task # of a row on the card when the card is created', async () => {
    let dispatcher = createBoardDispatcher({
      service,
      sourceId: 'memory:test',
    });
    await dispatcher.start(taskOf('OPS-84', {
      'Task #': ' 84 ',
    }));

    assert.equal(service.getCard('tracker-ops-84').metadata.tracker.taskNumber, '84');
  });

  it('fills the Task # on a card that already exists when its task is picked up again', async () => {
    let dispatcher = createBoardDispatcher({
      service,
      sourceId: 'memory:test',
    });
    await dispatcher.start(taskOf('OPS-85', {}));
    let before = service.getCard('tracker-ops-85');
    assert.equal(before.metadata.tracker.taskNumber, undefined);

    await dispatcher.start(taskOf('OPS-85', {
      'Task #': '85',
    }));

    let after = service.getCard('tracker-ops-85');
    assert.equal(after.metadata.tracker.taskNumber, '85');
    assert.equal(after.metadata.tracker.revision, before.metadata.tracker.revision);
    assert.equal(after.metadata.tracker.workRevision ?? null, before.metadata.tracker.workRevision ?? null);
    assert.equal(after.metadata.tracker.fingerprint ?? null, before.metadata.tracker.fingerprint ?? null);
    assert.equal(after.columnId, before.columnId);
  });

  it('keeps the stored Task # when the cell empties or the row drops the column', async () => {
    let dispatcher = createBoardDispatcher({
      service,
      sourceId: 'memory:test',
    });
    await dispatcher.start(taskOf('OPS-86', {
      'Task #': '86',
    }));

    await dispatcher.start(taskOf('OPS-86', {
      'Task #': '',
    }));
    assert.equal(service.getCard('tracker-ops-86').metadata.tracker.taskNumber, '86');

    await dispatcher.applyEvent('tracker-ops-86', taskOf('OPS-86', {}), {
      key: 'OPS-86:priority:2',
      kind: 'priority',
      taskId: 'OPS-86',
      revision: 1,
    });
    assert.equal(service.getCard('tracker-ops-86').metadata.tracker.taskNumber, '86');
  });

  it('takes the number from a configured cardFields.taskNumber column instead of the default', async () => {
    let dispatcher = createBoardDispatcher({
      service,
      sourceId: 'memory:test',
      cardFields: {
        taskNumber: 'No.',
      },
    });
    await dispatcher.start(taskOf('OPS-87', {
      'Task #': '1',
      'No.': '87',
    }));

    assert.equal(service.getCard('tracker-ops-87').metadata.tracker.taskNumber, '87');
  });

  it('leaves a card without the column unchanged', async () => {
    let dispatcher = createBoardDispatcher({
      service,
      sourceId: 'memory:test',
    });
    await dispatcher.start(taskOf('OPS-88', {}));

    assert.equal('taskNumber' in service.getCard('tracker-ops-88').metadata.tracker, false);
  });

  it('shows #<number> before the task id on the card chip', () => {
    let chips = cardMetaChips({
      metadata: {
        tracker: {
          taskId: 'OPS-84',
          taskNumber: '84',
        },
      },
    }, { showProject: false });

    assert.equal(chips[0].label, '#84 OPS-84');
  });

  it('shows the task id alone on a chip of a card without a number', () => {
    let chips = cardMetaChips({
      metadata: {
        tracker: {
          taskId: 'OPS-89',
        },
      },
    }, { showProject: false });

    assert.equal(chips[0].label, 'OPS-89');
  });
});
