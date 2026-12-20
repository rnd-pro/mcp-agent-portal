import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { createBoardDispatcher } from '../../src/node/tracker-queue/board-dispatcher.js';
import { createJsonFileTaskSource } from '../../src/node/tracker-queue/task-sources.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { trackerBudget } from './fixtures/tracker-host.js';

describe('tracker queue status of a delegating card', () => {
  let tmpDir;
  let sg;
  let service;
  let dispatcher;
  let queue;
  let filePath;
  let rootId = 'tracker-ops-9';

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-queue-delegation-'));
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
    filePath = path.join(tmpDir, 'tasks.json');
    fs.writeFileSync(filePath, JSON.stringify({
      rows: [
        {
          id: 'OPS-9',
          title: 'Split the migration',
          description: 'Delegated.',
          assignee: 'worker-1',
          status: 'New',
        },
      ],
    }));
    let source = createJsonFileTaskSource({
      path: filePath,
    });
    dispatcher = createBoardDispatcher({
      service,
      sourceId: source.id,
    });
    queue = createTrackerQueue({
      readBudget: trackerBudget,
      source,
      dispatcher,
      workerId: 'worker-1',
      installationId: 'inst-a',
      stateDir: path.join(tmpDir, 'queue'),
      fields: {
        output: 'output',
      },
      claimedPatch: {
        status: 'In progress',
      },
      donePatch: {
        status: 'Done',
      },
    });
    await queue.poll();
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  function putCard(id, patch) {
    let base = service.getCard(rootId);
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...base,
          ...patch,
          id,
        },
      },
    ], 'test');
  }

  function closeRoot(children) {
    putCard(rootId, {
      columnId: 'done',
    });
    children.forEach(([id, columnId]) => putCard(id, {
      columnId,
      parentCardId: rootId,
      metadata: {
        rootCardId: rootId,
      },
    }));
  }

  it('reports running while a delegated child is not finished', async () => {
    closeRoot([
      [
        'child-a',
        'done',
      ],
      [
        'child-b',
        'ready',
      ],
    ]);

    assert.equal((await dispatcher.status(rootId)).state, 'running');
  });

  it('writes no finish to the row while a child is open', async () => {
    closeRoot([
      [
        'child-a',
        'ready',
      ],
    ]);

    let result = await queue.poll();

    assert.deepEqual(result.finished ?? [], []);
    let row = JSON.parse(fs.readFileSync(filePath, 'utf8')).rows[0];
    assert.equal(row.status, 'In progress');
  });

  it('reports done when every child is done', async () => {
    closeRoot([
      [
        'child-a',
        'done',
      ],
      [
        'child-b',
        'done',
      ],
    ]);

    assert.equal((await dispatcher.status(rootId)).state, 'done');
  });

  it('reports failed when a child ended rejected and none is open', async () => {
    closeRoot([
      [
        'child-a',
        'done',
      ],
      [
        'child-b',
        'rejected',
      ],
    ]);

    let report = await dispatcher.status(rootId);

    assert.equal(report.state, 'failed');
    assert.match(report.notification, /child-b/);
  });

  it('reports done for a closed card without children', async () => {
    closeRoot([]);

    assert.equal((await dispatcher.status(rootId)).state, 'done');
  });
});
