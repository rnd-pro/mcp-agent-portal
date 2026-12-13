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
          context: 'Approved by the owner.',
          repo: '',
        },
      ],
    }));
    let source = createJsonFileTaskSource({
      path: filePath,
    });
    let dispatcher = createBoardDispatcher({
      service,
      sourceId: source.id,
      contextFields: [
        'context',
        'repo',
      ],
    });
    let queue = createTrackerQueue({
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
    assert.equal(card.body, 'Keep a week.\n\ncontext: Approved by the owner.');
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
          metadata: {
            ...card.metadata,
            publication: {
              branch: 'agent-portal/tracker-ops-7',
              baseRef: 'rnd-pro/ops-7',
              commit: '0123456789abcdef0123',
            },
          },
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
    assert.equal(row.output, 'Board agent-workflow-default, card tracker-ops-7 (Done); commit 0123456789ab on agent-portal/tracker-ops-7, merged into rnd-pro/ops-7');
    assert.equal(await dispatcher.status('missing-card'), 'unknown');
  });

  it('sends claimed New tasks straight to the orchestrate column and others to intake', async () => {
    let alerts = [];
    let dispatcher = createBoardDispatcher({
      service,
      sourceId: 'memory:test',
      autoRun: {
        statuses: [
          'New',
        ],
      },
      onAlert: alert => alerts.push(alert),
    });

    await dispatcher.start({
      taskId: 'OPS-10',
      title: 'Automatic',
      description: 'Runs without approval.',
      status: 'In progress',
      claimedStatus: 'New',
    });
    await dispatcher.start({
      taskId: 'OPS-11',
      title: 'Needs approval',
      description: '',
      status: 'Review',
    });

    let automatic = service.getCard('tracker-ops-10');
    let board = service.ensureBoard(automatic.boardId);
    let column = board.columns.find(item => item.id === automatic.columnId);
    assert.equal(column.automation.action, 'orchestrate');
    assert.equal(column.automation.trigger, 'on_enter');
    assert.equal(automatic.owner, 'orchestrator');
    assert.deepEqual(automatic.acceptanceCriteria, [
      'The tracker task "Automatic" is done as described.',
    ]);
    let manual = service.getCard('tracker-ops-11');
    assert.notEqual(manual.columnId, automatic.columnId);
    assert.equal(manual.owner ?? null, null);
    for (let alert of alerts) assert.equal(alert.reason, 'auto_run_waiting');
  });

  it('routes automatic tasks through the model routing policy instead of one autoRun model, and records the model on the run', async () => {
    let delegated = [];
    let routed = createWorkflowBoardService({
      stateGraph: sg,
      projectRoot: tmpDir,
      proxyManager: {
        projectRoot: tmpDir,
        async requestFromChild(server, method, params) {
          delegated.push(params.arguments);
          return {
            content: [
              {
                type: 'text',
                text: 'Task started. task_id: 0b6f3c2e-5d1a-4c7e-9f00-1a2b3c4d5e6f',
              },
            ],
            structuredContent: {
              routing: {
                provider: 'claude',
                model: 'claude-sonnet-5-5',
                tier: 'planning',
                stage: params.arguments.stage,
                source: 'policy',
                reason: 'stage orchestrate: planning',
              },
            },
          };
        },
      },
    });
    let dispatcher = createBoardDispatcher({
      service: routed,
      sourceId: 'memory:test',
      autoRun: {
        statuses: [
          'New',
        ],
        provider: 'claude',
        model: 'claude-opus-5-5',
        complexity: 'high',
      },
    });

    await dispatcher.start({
      taskId: 'OPS-12',
      title: 'Routed',
      description: 'Runs on the routed model.',
      status: 'In progress',
      claimedStatus: 'New',
    });

    let card = routed.getCard('tracker-ops-12');
    assert.equal(card.provider, null, 'autoRun.provider is ignored');
    assert.equal(card.model, null, 'autoRun.model is ignored');
    assert.equal(card.complexity, 'high');
    assert.equal(delegated.length, 1);
    assert.equal(delegated[0].provider, undefined);
    assert.equal(delegated[0].model, undefined);
    assert.equal(delegated[0].stage, 'orchestrate');
    assert.equal(delegated[0].complexity, 'high');
    assert.equal(delegated[0].resource_group, undefined);
    assert.equal(delegated[0].agent_slug, 'orchestrator');
    let [run] = Object.values(sg.get('workflowRuns') ?? {}).filter(item => item.cardId === card.id);
    assert.equal(run.routing.model, 'claude-sonnet-5-5');
    assert.equal(run.routing.reason, 'stage orchestrate: planning');
  });

  it('marks automatic tasks without a code target as result-only cards', async () => {
    let dispatcher = createBoardDispatcher({
      service,
      sourceId: 'memory:test',
      autoRun: {
        statuses: [
          'New',
        ],
        codeField: 'Repo',
      },
    });

    for (let [taskId, repo] of [
      [
        'OPS-13',
        '',
      ],
      [
        'OPS-14',
        'rnd-pro/agent-portal',
      ],
    ]) {
      await dispatcher.start({
        taskId,
        title: taskId,
        description: '',
        status: 'In progress',
        claimedStatus: 'New',
        fields: {
          Repo: repo,
        },
      });
    }

    assert.equal(service.getCard('tracker-ops-13').metadata.deliverable, 'result');
    assert.equal(service.getCard('tracker-ops-14').metadata.deliverable, 'code');
  });

  it('puts tracker cards in the registered project of the board repository, so the project view shows them', async () => {
    let dispatcher = createBoardDispatcher({
      service,
      sourceId: 'memory:test',
    });
    let task = taskId => ({
      taskId,
      title: taskId,
      description: '',
      status: 'In progress',
      claimedStatus: 'To do',
      fields: {},
    });
    await dispatcher.start(task('OPS-20'));
    assert.equal(service.getCard('tracker-ops-20').projectId, null, 'no registered project: no project id');

    let { id: projectId } = sg.addProject({
      path: tmpDir,
      name: 'repo',
    });
    await dispatcher.start(task('OPS-21'));
    assert.equal(service.getCard('tracker-ops-21').projectId, projectId);
    let projectCards = service.getBoardProjection({ projectId }).cards.map(card => card.id);
    assert.deepEqual(projectCards, ['tracker-ops-21']);
  });

  it('runs as a portal plugin that polls its configured source', async () => {
    let previousStateDir = process.env.PORTAL_STATE_DIR;
    process.env.PORTAL_STATE_DIR = path.join(tmpDir, 'portal');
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
      if (previousStateDir === undefined) delete process.env.PORTAL_STATE_DIR;
      else process.env.PORTAL_STATE_DIR = previousStateDir;
    }
  });
});
