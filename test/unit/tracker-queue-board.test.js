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

describe('tracker queue on the workflow board', () => {
  let tmpDir;
  let sg;
  let service;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-queue-board-'));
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

  it('imports a claimed task as one card, writes its id back and closes the row when the card is done', async () => {
    let filePath = path.join(tmpDir, 'tasks.json');
    fs.writeFileSync(filePath, JSON.stringify({
      rows: [
        {
          id: 'OPS-7',
          title: 'Rotate the logs',
          description: 'Keep a week.',
          assignee: 'worker-1',
          status: 'To do',
        },
      ],
    }));
    let source = createJsonFileTaskSource({
      path: filePath,
    });
    let dispatcher = createBoardDispatcher({
      service,
      sourceId: source.id,
    });
    let queue = createTrackerQueue({
      source,
      dispatcher,
      workerId: 'worker-1',
      installationId: 'inst-a',
      stateDir: path.join(tmpDir, 'queue'),
      claimedPatch: {
        status: 'In progress',
      },
      donePatch: {
        status: 'Done',
      },
    });

    let first = await queue.poll();

    assert.deepEqual(first.claimed, [
      {
        taskId: 'OPS-7',
        rowKey: '1',
        sessionId: 'tracker-ops-7',
      },
    ]);
    let card = service.getCard('tracker-ops-7');
    assert.equal(card.title, 'Rotate the logs');
    assert.equal(card.metadata.tracker.taskId, 'OPS-7');
    assert.equal(await dispatcher.status('tracker-ops-7'), 'running');
    assert.deepEqual(await dispatcher.start({
      taskId: 'OPS-7',
      title: 'Rotate the logs',
    }), {
      sessionId: 'tracker-ops-7',
    });
    let row = JSON.parse(fs.readFileSync(filePath, 'utf8')).rows[0];
    assert.equal(row.session, 'tracker-ops-7');
    assert.equal(row.status, 'In progress');

    sg.commit([
      {
        op: 'set',
        path: 'workflowCards/tracker-ops-7',
        value: {
          ...card,
          columnId: 'done',
        },
      },
    ], 'test');
    let second = await queue.poll();

    assert.deepEqual(second.finished, [
      {
        taskId: 'OPS-7',
        state: 'done',
      },
    ]);
    row = JSON.parse(fs.readFileSync(filePath, 'utf8')).rows[0];
    assert.equal(row.status, 'Done');
    assert.equal(row.claim, '');
    assert.equal(await dispatcher.status('missing-card'), 'unknown');
  });

  it('runs as a portal plugin that polls its configured source', async () => {
    let previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = path.join(tmpDir, 'portal', 'agent-portal.json');
    let plugin = await import('../../src/node/plugins/tracker-queue/index.js');
    let filePath = path.join(tmpDir, 'plugin-tasks.json');
    fs.writeFileSync(filePath, JSON.stringify([
      {
        id: 'OPS-8',
        title: 'Plugin task',
        assignee: 'worker-2',
      },
    ]));
    try {
      await plugin.init({
        mcpProxy: {
          workflowBoardService: service,
        },
      }, {
        workerId: 'worker-2',
        source: {
          type: 'json-file',
          path: filePath,
        },
      });
      for (let attempt = 0; attempt < 50 && !JSON.parse(fs.readFileSync(filePath, 'utf8'))[0].session; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      let row = JSON.parse(fs.readFileSync(filePath, 'utf8'))[0];
      assert.equal(row.session, 'tracker-ops-8');
      assert.match(row.claim, /^worker-2@\S+ #/);
      assert.ok(fs.existsSync(path.join(tmpDir, 'portal', 'tracker-queue')));
    } finally {
      await plugin.destroy();
      if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
      else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    }
  });
});
