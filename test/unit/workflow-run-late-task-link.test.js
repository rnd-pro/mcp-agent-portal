import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

describe('workflow run whose task id arrives late', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let proxy;
  let service;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-late-link-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1000;
    idSeq = 0;
    proxy = { requestFromChild: async () => ({ content: [{ type: 'text', text: 'ok' }] }) };
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: (prefix) => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: { requestFromChild: (...args) => proxy.requestFromChild(...args), chatWsServer: { taskChatMap: new Map() } },
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function plantCard(id, columnId) {
    let created = service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId,
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      assignedAgent: 'backend-engineer',
      resourceGroup: 'impl',
      acceptanceCriteria: ['Done when audited'],
      actor: 'test',
    });
    sg.commit([
      { op: 'set', path: `workflowCards/${id}`, value: { ...created.card, columnId, lifecycle: 'running' } },
    ], 'test:plant-card');
  }

  function plantRequestedRun(cardId, runId) {
    sg.commit([{ op: 'set', path: `workflowRuns/${runId}`, value: {
      schema: 'workflow-run/v1', id: runId, boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId,
      status: 'requested', taskIds: [], startedAt: 900, updatedAt: 901,
    } }], 'test:plant-run');
  }

  it('links a requested run with no task ids to its finished task and completes it', async () => {
    plantCard('late-link', 'in-progress');
    plantRequestedRun('late-link', 'run-late-link');
    let runtimeTasks = new Map([
      ['task-1', { id: 'task-1', status: 'completed', workflowRunId: 'run-late-link', updatedAt: 1400, completedAt: 1400 }],
    ]);

    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, runtimeTasks);

    let run = sg.get('workflowRuns/run-late-link');
    assert.deepEqual(run.taskIds, ['task-1']);
    assert.equal(run.status, 'completed');
    assert.ok(sg.get('workflowCards/late-link').entityRefs.taskIds.includes('task-1'));
  });

  it('leaves a requested run without any matching task requested and unlinked', async () => {
    plantCard('no-match', 'in-progress');
    plantRequestedRun('no-match', 'run-no-match');
    let runtimeTasks = new Map([
      ['task-other', { id: 'task-other', status: 'completed', workflowRunId: 'run-other', updatedAt: 1400, completedAt: 1400 }],
    ]);

    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, runtimeTasks);

    let run = sg.get('workflowRuns/run-no-match');
    assert.equal(run.status, 'requested');
    assert.deepEqual(run.taskIds, []);
  });

  it('keeps a newer run status when the delegation result arrives after reconcile', async () => {
    plantCard('late-delegate', 'ready');
    let releaseDelegation;
    let delegationStarted = new Promise((started) => {
      proxy.requestFromChild = (server) => {
        if (server !== 'agent-pool') return Promise.resolve({ content: [{ type: 'text', text: 'ok' }] });
        started();
        return new Promise((resolve) => {
          releaseDelegation = () => resolve({ content: [{ type: 'text', text: 'Started task task-late-1' }] });
        });
      };
    });

    let orchestrating = service.orchestrateWorkItem({ cardId: 'late-delegate' });
    await delegationStarted;
    let [run] = Object.values(sg.get('workflowRuns')).filter(item => item.cardId === 'late-delegate');
    assert.equal(run.status, 'requested');

    let runtimeTasks = new Map([
      ['task-late-1', { id: 'task-late-1', status: 'completed', workflowRunId: run.id, updatedAt: 1400, completedAt: 1400 }],
    ]);
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, runtimeTasks);
    assert.equal(sg.get(`workflowRuns/${run.id}`).status, 'completed');

    releaseDelegation();
    await orchestrating;

    let stored = sg.get(`workflowRuns/${run.id}`);
    assert.equal(stored.status, 'completed');
    assert.deepEqual(stored.taskIds, ['task-late-1']);
  });
});
