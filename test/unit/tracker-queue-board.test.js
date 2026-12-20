import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { createGroup, DEFAULT_GROUP_ROLES } from '../../packages/agent-pool-mcp/src/tools/groups.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { createBoardDispatcher } from '../../src/node/tracker-queue/board-dispatcher.js';
import { createJsonFileTaskSource } from '../../src/node/tracker-queue/task-sources.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { trackerBudget } from './fixtures/tracker-host.js';
import { parseClaim } from '../../src/node/tracker-queue/tracker-rows.js';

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

  it('keeps the claim and session through a transient card observation failure', async () => {
    let filePath = path.join(tmpDir, 'tasks.json');
    fs.writeFileSync(filePath, JSON.stringify({
      rows: [
        { id: 'OPS-72', title: 'First task', assignee: 'worker-1', status: 'To do' },
        { id: 'OPS-73', title: 'Second task', assignee: 'worker-1', status: 'To do' },
      ],
    }));
    let failRead = false;
    let creations = 0;
    let successfulReads = 0;
    let observedService = {
      ...service,
      getCard(id) {
        if (failRead && id === 'tracker-ops-72') {
          failRead = false;
          throw new Error('Temporary state read failure');
        }
        let card = service.getCard(id);
        if (id === 'tracker-ops-72') successfulReads++;
        return card;
      },
      async createWorkItem(...args) {
        creations++;
        return service.createWorkItem(...args);
      },
    };
    let source = createJsonFileTaskSource({ path: filePath });
    let dispatcher = createBoardDispatcher({ service: observedService, sourceId: source.id });
    let queue = createTrackerQueue({
      readBudget: trackerBudget,
      concurrency: 1,
      source,
      dispatcher,
      workerId: 'worker-1',
      installationId: 'inst-a',
      stateDir: path.join(tmpDir, 'queue'),
      claimedPatch: { status: 'In progress' },
      donePatch: { status: 'Done' },
    });
    let readRow = () => JSON.parse(fs.readFileSync(filePath, 'utf8')).rows[0];

    let first = await queue.poll();
    assert.equal(first.claimed[0].sessionId, 'tracker-ops-72');
    let claim = parseClaim(readRow().claim);
    assert.ok(claim);

    failRead = true;
    let interrupted = await queue.poll();
    assert.equal(failRead, false);
    assert.deepEqual(interrupted.finished, []);
    assert.deepEqual(interrupted.claimed, []);
    assert.equal(readRow().session, 'tracker-ops-72');
    assert.equal(parseClaim(readRow().claim)?.token, claim.token);

    let readsBeforeRecovery = successfulReads;
    let recovered = await queue.poll();
    assert.ok(successfulReads > readsBeforeRecovery);
    assert.deepEqual(recovered.finished, []);
    assert.deepEqual(recovered.claimed, []);
    assert.equal(readRow().session, 'tracker-ops-72');
    assert.equal(parseClaim(readRow().claim)?.token, claim.token);
    assert.equal(creations, 1);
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
    assert.equal((await dispatcher.status('tracker-ops-7')).state, 'running');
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
              commits: [{ sha: '0123456789abcdef0123', subject: 'feat: x', paths: ['src/x.js'], base: 'rnd-pro/ops-7', approvalId: 'a1', at: 1 }],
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
    assert.equal(row.output, 'Board agent-workflow-default, card tracker-ops-7 (Done); commit 0123456789ab on agent-portal/tracker-ops-7 (base rnd-pro/ops-7)');
    assert.equal(await dispatcher.status('missing-card'), 'unknown');
  });

  it('reports a needs-decision card as Waiting for user and a dependency wait as a note, then running again, without losing the claim', async () => {
    let filePath = path.join(tmpDir, 'tasks.json');
    fs.writeFileSync(filePath, JSON.stringify({
      rows: [
        {
          id: 'OPS-8',
          title: 'Rotate the keys',
          description: 'Quarterly.',
          assignee: 'worker-1',
          status: 'New',
          notification: '',
          output: '',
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
    let alerts = [];
    let queue = createTrackerQueue({
      readBudget: trackerBudget,
      source,
      dispatcher,
      workerId: 'worker-1',
      installationId: 'inst-a',
      stateDir: path.join(tmpDir, 'queue'),
      fields: {
        claim: 'notification',
        session: 'output',
        notification: 'notification',
        output: 'output',
      },
      claimedPatch: {
        status: 'In progress',
      },
      waitingPatch: {
        status: 'Waiting for user',
      },
      donePatch: {
        status: 'Done',
      },
      onAlert: alert => alerts.push(alert),
    });
    let readRow = () => JSON.parse(fs.readFileSync(filePath, 'utf8')).rows[0];
    let moveCard = (patch) => {
      let card = service.getCard('tracker-ops-8');
      sg.commit([
        {
          op: 'set',
          path: 'workflowCards/tracker-ops-8',
          value: {
            ...card,
            ...patch,
            metadata: {
              ...card.metadata,
              ...patch.metadata,
            },
          },
        },
      ], 'test');
    };

    await queue.poll();
    let claim = readRow().notification;
    assert.match(claim, /^worker-1@inst-a #[0-9a-f]+ until /);

    moveCard({
      columnId: 'needs-decision',
      metadata: {
        escalation: {
          kind: 'needs_decision',
          lastEscalation: {
            detail: 'Model claude-opus-5-5 is above the approved tier.',
          },
        },
      },
    });
    assert.equal((await dispatcher.status('tracker-ops-8')).state, 'waiting');
    await queue.poll();
    let row = readRow();
    assert.equal(row.status, 'Waiting for user');
    assert.equal(row.notification, `${claim}\nNeeds decision: Model claude-opus-5-5 is above the approved tier.`);
    assert.ok(alerts.some(alert => alert.reason === 'task_needs_decision'));
    await queue.poll();
    assert.equal(readRow().notification, row.notification, 'one write per state change');

    moveCard({
      columnId: 'in-progress',
      lifecycle: 'blocked',
      metadata: {
        escalation: null,
      },
    });
    await queue.poll();
    row = readRow();
    assert.equal(row.status, 'In progress');
    assert.equal(row.notification, `${claim}\nWaiting: dependency`);

    moveCard({
      lifecycle: 'running',
    });
    await queue.poll();
    row = readRow();
    assert.equal(row.status, 'In progress');
    assert.equal(row.notification, claim);

    moveCard({
      columnId: 'done',
    });
    let finished = await queue.poll();
    assert.deepEqual(finished.finished.map(item => item.state), ['done']);
    assert.equal(readRow().status, 'Done');
  });

  it('requires a configured resource group before creating a tracker card', async () => {
    let dispatcher = createBoardDispatcher({ service, sourceId: 'memory:test', cardFields: { resourceGroup: 'Pool' } });
    let start = Pool => dispatcher.start({ taskId: 'T1', title: 'Explicit group', description: '', status: 'New', fields: { Pool } });
    await assert.rejects(start('unknown'), { code: 'TRACKER_GROUP_REQUIRED' });
    await assert.rejects(start('Bad Name'), { code: 'TRACKER_GROUP_REQUIRED' });
    let profile = { provider: 'codex', model: 'fixture' };
    createGroup(tmpDir, { name: 'test-group', ...profile });
    await assert.rejects(start('test-group'), { code: 'TRACKER_GROUP_REQUIRED' });
    let roles = Object.fromEntries(DEFAULT_GROUP_ROLES.map(role => [role, profile]));
    createGroup(tmpDir, { name: 'test-group', roles: { ...roles, consult: { ...profile, model: 'auto' } } });
    await assert.rejects(start('test-group'), { code: 'TRACKER_GROUP_REQUIRED' });
    createGroup(tmpDir, { name: 'test-group', roles });
    let { sessionId } = await start('test-group');
    assert.equal(service.getCard(sessionId).resourceGroup, 'test-group');
  });

  it('maps the row priority, related tasks and acceptance criteria onto the card', async () => {
    let dispatcher = createBoardDispatcher({
      service,
      sourceId: 'memory:test',
      cardFields: {
        priority: 'Priority',
        related: 'Related',
        acceptance: 'Acceptance',
      },
    });
    await dispatcher.start({
      taskId: 'OPS-20',
      title: 'Earlier task',
      description: '',
      status: 'New',
      fields: {},
    });
    await dispatcher.start({
      taskId: 'OPS-21',
      title: 'Mapped task',
      description: 'Has row fields.',
      status: 'New',
      fields: {
        Priority: 'Urgent',
        Related: 'OPS-20, OPS-99',
        Acceptance: '- The report lists every host\n2. The totals match the source\n',
      },
    });

    let card = service.getCard('tracker-ops-21');
    assert.equal(card.priority, 'critical');
    assert.deepEqual(card.acceptanceCriteria, [
      'The report lists every host',
      'The totals match the source',
    ]);
    assert.deepEqual(card.metadata.tracker.related, [
      'OPS-20',
      'OPS-99',
    ]);
    assert.deepEqual(card.metadata.tracker.relatedCardIds, [
      'tracker-ops-20',
    ]);
    assert.equal(service.getCard('tracker-ops-20').priority ?? null, null, 'an empty field leaves the board default');
  });

  it('uses only an approved existing project root for the card working directory', async () => {
    let root = path.join(tmpDir, 'registered');
    let other = path.join(tmpDir, 'other');
    fs.mkdirSync(root);
    fs.mkdirSync(other);
    let dispatcher = createBoardDispatcher({
      service,
      sourceId: 'memory:test',
      cardFields: { projectRoot: 'Repo' },
      allowedProjectRoots: [root, path.join(tmpDir, 'missing')],
    });
    let task = {
      taskId: 'OPS-root',
      title: 'Project task',
      description: '',
      status: 'New',
      fields: { Repo: path.join(root, '.') },
    };
    await dispatcher.start(task);
    assert.equal(service.getCard('tracker-ops-root').cwd, fs.realpathSync(root));
    for (let repo of [other, 'registered', path.join(tmpDir, 'missing'), path.join(root, 'child')]) {
      await assert.rejects(dispatcher.start({ ...task, taskId: 'OPS-rejected', fields: { Repo: repo } }),
        /Unapproved or unavailable project root/);
    }
    await dispatcher.start({ ...task, taskId: 'OPS-blank', fields: { Repo: ' ' } });
    assert.equal(service.getCard('tracker-ops-blank').cwd ?? null, null);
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
    assert.equal(delegated[0].route.complexity, 'high', 'the Portal resolves complexity into the route');
    assert.equal(delegated[0].route.model, 'claude-sonnet-5-5', 'orchestrate planning plus high complexity stops at the architecture ceiling');
    assert.equal(delegated[0].route.tier, 'architecture');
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
        readBudget: trackerBudget,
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
