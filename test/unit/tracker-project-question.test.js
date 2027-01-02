import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
import { normalizeWorkflowEscalationState } from '../../src/iso/workflow-board.js';
import { cardReport } from '../../src/node/tracker-queue/board-progress.js';
import { createLoadReconciler } from '../../src/node/runtime-continuity/load-reconcile.js';

const CARD_ID = 'tracker-t-1';

describe('project of a tracker row before MAIN starts', () => {
  let configDir;
  let previousConfigPath;
  let harness;

  before(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-question-config-'));
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = path.join(configDir, 'agent-portal.json');
  });

  after(() => {
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  function start(project, options = {}) {
    harness = createTrackerHarness({
      ...options,
      rows: [
        {
          id: 'T-1',
          title: 'Fix the docs',
          description: 'Typos.',
          project,
        },
      ],
    });
    useMainCoordinator(harness, 'shop');
  }

  // One pass of the board loop, as the daemon runs it.
  async function tick() {
    let { service, board } = harness;
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, new Map(), { drive: true });
    await service.reconcileWorkflowEscalations({ boardId: board.id });
  }

  function register(name, folder = name) {
    harness.sg.addProject({
      name,
      path: path.join(harness.dir, folder),
    });
  }

  // The question an earlier version asked at intake instead of starting MAIN.
  function parkAtIntake(detail = '"docs" is not a registered Portal project. Register it, or answer with the registered project this task belongs to.') {
    let { service } = harness;
    let create = service.createWorkItem;
    service.createWorkItem = (input, context) => {
      service.createWorkItem = create;
      return create({
        ...input,
        metadata: {
          ...input.metadata,
          escalation: normalizeWorkflowEscalationState({
            lastEscalation: { kind: 'needs_human', detail: `Project ${detail}`, raisedBy: 'daemon', raisedAt: 1 },
            firstAt: 1,
            lastAt: 1,
          }),
        },
      }, context);
    };
  }

  // The dispatcher of the earlier version left the question open: the row shows it.
  async function parkedRow(options) {
    start('docs', options);
    parkAtIntake();
    let { status } = harness.dispatcher;
    harness.dispatcher.status = async cardId => cardReport(harness.service, harness.service.getCard(cardId));
    await harness.poll();
    await tick();
    await harness.poll();
    harness.dispatcher.status = status;
    assert.equal(harness.pool.calls.length, 0);
    assert.equal(harness.row('T-1').status, 'Waiting for user');
    assert.equal(harness.service.getCard(CARD_ID).columnId, 'needs-decision');
  }

  async function assertGoesOnOnce() {
    for (let time = 0; time < 3; time++) {
      await harness.poll(1500);
      await tick();
    }
    assert.equal(harness.pool.calls.length, 1, 'MAIN starts once');
    assert.equal(harness.runOf(CARD_ID).projectOrchestrator, 'main');
    assert.equal(harness.service.getRunsForCard(CARD_ID).length, 1);
    assert.equal(harness.service.getCard(CARD_ID).metadata.escalation, undefined);
    assert.equal(Object.keys(harness.sg.get('workflowCards')).filter(id => id.startsWith('tracker-')).length, 1);
    assert.equal(harness.row('T-1').status, 'In progress');
    assert.doesNotMatch(harness.row('T-1').notification, /not a registered/);
  }

  function routeTrackerToMain() {
    let result = harness.service.updateWorkflowColumn({
      columnId: 'ready',
      patch: { automation: { coordinator: 'tracker_main' } },
    });
    assert.equal(result.ok, true);
  }

  it('routes only new Tracker roots to MAIN and preserves both owners after a policy change', async () => {
    start('shop');
    routeTrackerToMain();
    await harness.close();
    harness = createTrackerHarness({ dir: harness.dir, rows: [] });
    let { service, runOf } = harness;
    let manual = await service.createWorkItem({
      id: 'manual', title: 'Review the shop', projectId: 'shop', columnId: 'ready',
      owner: 'orchestrator', acceptanceCriteria: ['Reviewed'],
      metadata: { mainRequest: true, tracker: { taskId: 'T-1' } },
      textSource: 'tracker_row',
    });
    assert.equal(manual.ok, true);
    assert.equal(manual.card.metadata.mainRequest, undefined);
    assert.equal(manual.card.metadata.tracker, undefined);
    assert.equal(manual.card.projectId, 'shop');
    assert.equal(harness.sg.getChat(runOf('manual').sessionChatId).projectId, 'shop');
    await harness.poll();
    let row = service.getCard(CARD_ID);
    assert.equal(harness.row('T-1').session, CARD_ID);
    assert.equal(row.metadata.requestedProject, 'shop');
    assert.equal(runOf(CARD_ID).projectOrchestrator, 'main');
    let replacement = service.updateWorkItem({
      cardId: CARD_ID, patch: { metadata: { tracker: { taskId: 'T-2' } } },
    });
    assert.equal(replacement.ok, true);
    assert.deepEqual(service.getCard(CARD_ID).metadata.tracker, row.metadata.tracker);
    assert.equal(harness.pool.calls.length, 2);
    assert.equal(service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { coordinator: 'main' } } }).ok, true);
    let edited = service.updateWorkItem({ cardId: 'manual', patch: { title: 'Review shop hours' } });
    assert.equal(edited.ok, true);
    assert.equal(service.getCard('manual').title, 'Review shop hours');
    assert.equal(service.getCard('manual').projectId, 'shop');
    assert.equal(service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { coordinator: null } } }).ok, true);
    harness.editRow('T-1', { title: 'Review the documentation' });
    await harness.settle();
    assert.equal(service.getCard(CARD_ID).metadata.tracker.revision, 2);
    assert.equal(service.getCard(CARD_ID).metadata.mainRequest, true);
    assert.equal(harness.pool.calls.length, 2);
  });

  it('keeps a same-name manual card separate from the claim and its related links after restart', async () => {
    start('shop');
    routeTrackerToMain();
    harness.readyCard(CARD_ID, { columnId: 'backlog' });
    await harness.poll();
    let id = harness.row('T-1').session;
    assert.notEqual(id, CARD_ID);
    assert.equal(harness.runOf(id).projectOrchestrator, 'main');
    assert.equal(harness.service.getCard(CARD_ID).metadata.tracker, undefined);
    assert.equal(harness.runOf(CARD_ID), null);
    await harness.close();
    harness = createTrackerHarness({ dir: harness.dir, rows: [] });
    await harness.poll();
    assert.equal(harness.dispatcher.locate({ taskId: 'T-1' }).card.sessionId, id);
    assert.equal(harness.pool.calls.length, 0);
    let related = await harness.dispatcher.start({
      taskId: 'T-2', title: 'Review result', status: 'New', fields: { related: 'T-1' },
    });
    assert.deepEqual(harness.service.getCard(related.sessionId).metadata.tracker.relatedCardIds, [id]);
  });

  for (let [title, project, patterns] of [
    ['a typo', 'shpo', [/Not identified: \["shpo"\]/]],
    ['a new goal', 'Customs research', [/Not identified: \["Customs research"\]/]],
    ['a known and an unknown name', 'Conveyor / Shop', [/Identified \(id, name\): \[\["shop","shop"\]\]/, /Not identified: \["Conveyor"\]/]],
    ['an ambiguous name', 'docs', [/"docs" matches /]],
  ]) {
    it(`starts MAIN once for ${title} and tells it what the registry knows`, async () => {
      start(project);
      routeTrackerToMain();
      register('docs', 'docs-a');
      register('Docs', 'docs-b');
      await harness.poll();
      assert.equal(harness.row('T-1').session, CARD_ID);
      await assertGoesOnOnce();
      let [{ prompt, system_prompt: rules }] = harness.pool.calls;
      assert.ok(prompt.includes(`Requested project: ${JSON.stringify(project)}`), prompt);
      for (let pattern of patterns) assert.match(prompt, pattern);
      assert.match(rules, /Registered projects \(id, name\): .*"shop","shop"/);
      assert.equal(Object.keys(harness.sg.get('projects')).length, 3, 'the board registers nothing itself');
      await assert.rejects(harness.service.decomposeWorkItem({
        cardId: CARD_ID,
        childItems: [{ title: 'Part', projectId: project, owner: 'orchestrator', acceptanceCriteria: ['Done'] }],
      }), /Resolve the child project/);
      await harness.close();
      harness = createTrackerHarness({ dir: harness.dir, rows: [] });
      await harness.poll(1500);
      await harness.poll();
      assert.equal(harness.pool.calls.length, 0, 'a restart starts nothing again');
      assert.equal(harness.service.getRunsForCard(CARD_ID).length, 1);
    });
  }

  it('lets a card parked by an earlier version go on once', async () => {
    await parkedRow();
    await assertGoesOnOnce();
    assert.match(harness.pool.calls[0].prompt, /Not identified: \["docs"\]/);
  });

  it('lets a card parked by an earlier version go on after a restart', async () => {
    await parkedRow();
    await harness.close();
    harness = createTrackerHarness({ dir: harness.dir, rows: [] });
    await assertGoesOnOnce();
    await harness.close();
    harness = createTrackerHarness({ dir: harness.dir, rows: [] });
    await harness.poll(1500);
    await harness.poll();
    assert.equal(harness.pool.calls.length, 0);
    assert.equal(harness.service.getRunsForCard(CARD_ID).length, 1);
  });

  for (let [title, patch] of [
    ['its title', { title: 'Fix the guide' }],
    ['its project', { project: 'shop' }],
    ['its input', { input: 'It belongs to shop.' }],
    ['its status to New', { status: 'New' }],
  ]) {
    it(`starts a parked card once when the owner changes ${title} at the update`, async () => {
      await parkedRow({ contextFields: ['input'] });
      harness.editRow('T-1', patch);
      await assertGoesOnOnce();
    });
  }

  it('starts a parked card that the owner paused only after the pause', async () => {
    await parkedRow();
    harness.editRow('T-1', { status: 'Paused' });
    for (let time = 0; time < 3; time++) {
      await harness.poll(1500);
      await tick();
    }
    assert.equal(harness.pool.calls.length, 0);
    harness.editRow('T-1', { status: 'In progress' });
    await assertGoesOnOnce();
  });

  it('starts a parked card once when its row is claimed again at the update', async () => {
    await parkedRow();
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    harness.editRow('T-1', { assignee: 'w1', status: 'New' });
    await assertGoesOnOnce();
  });

  it('leaves the other questions of a card without a run open', async () => {
    start('docs');
    parkAtIntake('budget is used up.');
    for (let time = 0; time < 3; time++) {
      await harness.poll(1500);
      await tick();
    }
    assert.equal(harness.pool.calls.length, 0);
    assert.match(harness.service.getCard(CARD_ID).metadata.escalation.detail, /budget/);
  });

  it('leaves a question of MAIN about the project open', async () => {
    start('docs');
    await harness.poll();
    await harness.finish(CARD_ID, 'Project "docs" matches several registered projects: a, b.\nWORKFLOW_RESULT: needs_human');
    for (let time = 0; time < 3; time++) {
      await tick();
      await harness.poll(1500);
    }
    assert.equal(harness.pool.calls.length, 1);
    assert.equal(harness.row('T-1').status, 'Waiting for user');
  });

  it('does not infer the service project for a global row before or after a title edit', async () => {
    start('');
    harness.sg.addProject({ name: 'Portal', path: harness.dir });
    await harness.poll();
    let card = () => harness.service.getCard(CARD_ID);
    assert.equal(card().metadata.mainRequest, true);
    assert.equal(card().metadata.requestedProject, null);
    harness.editRow('T-1', { title: 'Proofread the docs' });
    await harness.settle();
    assert.equal(card().metadata.tracker.revision, 2);
    assert.equal(card().metadata.requestedProject, null);
    assert.equal(harness.pool.calls.length, 1);
  });

  it('keeps the registered service project for local intake without MAIN', async () => {
    start('');
    harness.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { coordinator: null } } });
    let portal = harness.sg.addProject({ name: 'Portal', path: harness.dir });
    await harness.poll();
    assert.equal(harness.service.getCard(CARD_ID).projectId, portal.id);
  });

  it('applies a new project before resuming the same claim across a restart', async () => {
    start('shop', { stageField: 'stage' });
    register('Docs');
    await harness.poll();
    let claim = harness.row('T-1').claim;
    let initial = harness.runOf(CARD_ID);
    harness.editRow('T-1', { status: 'Paused' });
    await harness.poll();
    harness.editRow('T-1', { status: 'In progress', project: 'Docs' });
    assert.deepEqual((await harness.poll()).events, []);
    assert.equal(harness.runOf(CARD_ID).status, 'paused');
    assert.match(harness.row('T-1').stage, /project edit/);
    await harness.close();
    harness = createTrackerHarness({ dir: harness.dir, rows: [], stageField: 'stage' });
    let released = [];
    let request = harness.pool.proxy.requestFromChild;
    harness.pool.proxy.requestFromChild = async (server, method, payload) => {
      if (payload?.name === 'suspend_task' && payload.arguments.release) {
        released.push(payload.arguments.task_id);
      }
      return request(server, method, payload);
    };
    let { events } = await harness.poll(1500);
    assert.deepEqual(events.map(item => [item.kind, item.revision]), [
      ['requirement_change', 2], ['resume', 2],
    ]);
    assert.doesNotMatch(harness.row('T-1').stage, /project edit/);
    assert.equal(harness.service.getCard(CARD_ID).metadata.requestedProject, 'Docs');
    assert.equal(harness.service.getCard(CARD_ID).metadata.tracker.revision, 2);
    assert.equal(harness.runOf(CARD_ID).id, initial.id);
    assert.deepEqual(released, []);
    assert.deepEqual((await harness.poll()).events, []);
    assert.equal(harness.pool.calls.length, 0);
    await harness.finish(CARD_ID, 'Old project result.\nWORKFLOW_RESULT: completed');
    await tick();
    await tick();
    let next = harness.runOf(CARD_ID);
    let prior = harness.service.getRunsForCard(CARD_ID).find(run => run.id === initial.id);
    assert.equal(prior.status, 'stopped');
    assert.equal(next.projectOrchestrator, 'main');
    assert.equal(next.inputRevision, 2);
    assert.equal(harness.pool.calls.length, 1);
    assert.match(harness.pool.calls[0].prompt, /Requested project: "Docs"/);
    assert.equal(harness.row('T-1').claim, claim);
  });

  it('waits for evidence before replacing an old worker lost during restart', async () => {
    start('shop');
    register('Docs');
    await harness.poll();
    let initial = harness.runOf(CARD_ID);
    let [id] = initial.taskIds;
    harness.editRow('T-1', { status: 'Paused' });
    await harness.poll();
    harness.editRow('T-1', { project: 'Docs', status: 'In progress' });
    await harness.poll();
    await harness.close();
    harness = createTrackerHarness({ dir: harness.dir, rows: [] });
    await harness.poll(1500);
    let { service, dir, board } = harness;
    let restore = createLoadReconciler({ ledgerDir: dir, runControlsDir: dir, readTable: () => null });
    let uncertain = restore(id, { id, status: 'running', continuity: { outcome: 'process_unverified' } });
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, new Map([[id, uncertain.task]]));
    await tick();
    assert.equal(harness.pool.calls.length, 0);
    assert.equal(service.cardWaiting(CARD_ID)?.cause, 'run_recovery');
    await assert.rejects(service.orchestrateWorkItem({ cardId: CARD_ID }), /checkpoint/);
    assert.equal(harness.pool.calls.length, 0);
    let gone = restore(id, { id, status: 'running' });
    assert.equal(gone.outcome, 'lost');
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, new Map([[id, gone.task]]));
    await tick();
    await tick();
    assert.equal(service.getRunsForCard(CARD_ID).find(run => run.id === initial.id).status, 'stopped');
    assert.equal(harness.pool.calls.length, 1);
    assert.equal(harness.runOf(CARD_ID).inputRevision, 2);
    assert.match(harness.pool.calls[0].prompt, /Requested project: "Docs"/);
  });

  it('gives MAIN the current project when a reassigned task returns before its release', async () => {
    start('shop');
    register('Docs');
    await harness.poll();
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    harness.editRow('T-1', { assignee: 'w1', status: 'New', project: 'Docs' });
    await harness.settle();
    let prior = harness.runOf(CARD_ID);
    assert.equal(prior.suspension?.supersededByRevision, 2);
    await harness.finish(CARD_ID, 'Outdated response.');
    await tick();
    await tick();
    assert.equal(harness.pool.calls.length, 2);
    assert.match(harness.pool.calls.at(-1).prompt, /Requested project: "Docs"/);
    assert.equal(harness.runOf(CARD_ID).inputRevision, 2);
  });

  it('honours cancellation during a project edit without resuming the previous run', async () => {
    start('shop');
    register('Docs');
    await harness.poll();
    harness.editRow('T-1', { status: 'Paused' });
    await harness.poll();
    harness.editRow('T-1', { status: 'In progress', project: 'Docs' });
    await harness.poll();
    harness.editRow('T-1', { status: 'Cancelled' });
    assert.deepEqual((await harness.poll()).events.map(item => item.kind), ['cancellation']);
    assert.equal(harness.service.getCard(CARD_ID).metadata.resolution.status, 'cancelled');
    assert.deepEqual((await harness.poll(1500)).events, []);
    assert.equal(harness.pool.calls.length, 1);
  });

  it('resumes once if the owner reverts the project before the edit settles', async () => {
    start('shop');
    register('Docs');
    await harness.poll();
    harness.editRow('T-1', { status: 'Paused' });
    await harness.poll();
    harness.editRow('T-1', { status: 'In progress', project: 'Docs' });
    await harness.poll();
    assert.equal(harness.runOf(CARD_ID).status, 'paused');
    harness.editRow('T-1', { project: 'shop' });
    assert.deepEqual((await harness.poll()).events.map(item => item.kind), ['resume']);
    assert.equal(harness.service.getCard(CARD_ID).metadata.requestedProject, 'shop');
    assert.equal(harness.runOf(CARD_ID).status, 'running');
    assert.deepEqual((await harness.poll(1500)).events, []);
  });

  for (let [title, project] of [
    ['a registered name', 'Shop'],
    ['several registered projects', 'shop, Site'],
    ['the folder of a registered project', 'site-folder'],
    ['no project', ''],
  ]) {
    it(`starts MAIN at once for a row that names ${title}`, async () => {
      start(project);
      register('Site', 'site-folder');
      await harness.poll();
      assert.equal(harness.pool.calls.length, 1);
      assert.equal(harness.service.getCard(CARD_ID).metadata.escalation, undefined);
    });
  }
});
