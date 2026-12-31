import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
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

  function assertAsked(pattern) {
    let row = harness.readRows()[0];
    assert.equal(harness.pool.calls.length, 0, 'no run is spent on an unknown project');
    assert.equal(harness.service.getRunsForCard(CARD_ID).length, 0);
    assert.equal(row.status, 'Waiting for user');
    assert.match(harness.service.getCard(CARD_ID).metadata.escalation.detail, pattern);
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

  it('asks for the project the registry does not know, and starts the same card once it is registered', async () => {
    start('docs');
    routeTrackerToMain();
    await harness.poll();
    await tick();
    await tick();
    await harness.poll();
    assertAsked(/"docs" is not a registered/);
    assert.equal(harness.service.getCard(CARD_ID).columnId, 'needs-decision');
    assert.equal(harness.records('decision', CARD_ID).filter(record => record.kind === 'project_unresolved').length, 1);

    register('docs');
    await harness.poll();
    await tick();
    await harness.poll();
    await tick();

    assert.equal(harness.pool.calls.length, 1, 'MAIN starts once');
    assert.equal(harness.runOf(CARD_ID).projectOrchestrator, 'main');
    assert.equal(Object.keys(harness.sg.get('workflowCards')).filter(id => id.startsWith('tracker-')).length, 1);
    assert.equal(Object.keys(harness.sg.get('projects')).length, 2, 'the board registers nothing itself');
  });

  it('names the candidates of an ambiguous project', async () => {
    start('docs');
    register('docs', 'docs-a');
    register('Docs', 'docs-b');
    await harness.poll();
    await tick();
    await harness.poll();
    assertAsked(/matches several registered projects/);
  });

  it('starts MAIN once the owner corrects the project of the row', async () => {
    start('docs');
    await harness.poll();
    await tick();
    await harness.poll();
    harness.editRow('T-1', { project: 'shop' });
    await harness.settle();
    await tick();
    assert.equal(harness.pool.calls.length, 1);
    assert.match(harness.pool.calls[0].prompt, /Project named in the tracker: shop/);
  });

  it('keeps the question while the row changes and the project stays unknown', async () => {
    start('docs');
    await harness.poll();
    await tick();
    await harness.poll();
    for (let patch of [{ title: 'Fix the guide' }, { priority: 'High' }, { status: 'Ready' }, { project: 'manual' }]) {
      harness.editRow('T-1', patch);
      await harness.settle();
      await tick();
      await harness.poll();
      assertAsked(patch.project ? /"manual" is not a registered/ : /"docs" is not a registered/);
    }
    assert.equal(harness.service.getCard(CARD_ID).title, 'Fix the guide');
    register('docs');
    await harness.poll();
    await tick();
    assert.equal(harness.pool.calls.length, 0, 'the row no longer names this project');
    register('manual');
    await harness.poll();
    await tick();
    assert.equal(harness.pool.calls.length, 1);
    assert.match(harness.pool.calls[0].prompt, /Project named in the tracker: manual/);
  });

  it('keeps the question when an edit arrives before the row shows it', async () => {
    start('docs');
    await harness.poll();
    harness.editRow('T-1', { title: 'Fix the guide' });
    await harness.settle();
    await tick();
    await harness.poll();
    assertAsked(/"docs" is not a registered/);
  });

  it('starts MAIN when the owner writes new input for a project that stays unknown', async () => {
    start('docs', { contextFields: ['input'] });
    await harness.poll();
    await tick();
    await harness.poll();
    harness.editRow('T-1', { input: 'It belongs to shop.' });
    await harness.settle();
    await tick();
    assert.equal(harness.pool.calls.length, 1);
    assert.match(harness.pool.calls[0].prompt, /It belongs to shop/);
  });

  it('takes a shortened input for new input', async () => {
    start('docs', { contextFields: ['input'] });
    harness.editRow('T-1', { input: 'shop\n\nor site?' });
    await harness.poll();
    await tick();
    await harness.poll();
    assertAsked(/"docs" is not a registered/);
    harness.editRow('T-1', { title: 'Fix the guide' });
    await harness.settle();
    await tick();
    await harness.poll();
    assertAsked(/"docs" is not a registered/);
    harness.editRow('T-1', { input: 'shop' });
    await harness.settle();
    await tick();
    assert.equal(harness.pool.calls.length, 1);
  });

  for (let paused of [false, true]) {
    it(`keeps the question when the owner sets New${paused ? ' after a pause' : ''}`, async () => {
      start('docs');
      await harness.poll();
      await tick();
      await harness.poll();
      if (paused) {
        harness.editRow('T-1', { status: 'Paused' });
        await harness.poll();
      }
      harness.editRow('T-1', { status: 'New' });
      await harness.settle();
      await tick();
      await harness.poll();
      assertAsked(/"docs" is not a registered/);
      assert.match(harness.readRows()[0].notification, /"docs" is not a registered/);
    });
  }

  it('starts MAIN when the owner clears the project of the row', async () => {
    start('docs');
    await harness.poll();
    await tick();
    await harness.poll();
    harness.editRow('T-1', { project: '' });
    await harness.settle();
    await tick();
    assert.equal(harness.pool.calls.length, 1);
  });

  for (let [name, before, edits] of [
    ['written in the edit that pauses', '', [{ status: 'Paused', input: 'It is shop.' }]],
    ['written after the pause', '', [{ status: 'Paused' }, { input: 'It is shop.' }]],
    ['shortened after the pause', 'It is shop.\n\nOr site?', [{ status: 'Paused' }, { input: 'It is shop.' }]],
  ]) {
    it(`starts MAIN once after New with an input ${name}`, async () => {
      start('docs', { contextFields: ['input'] });
      harness.editRow('T-1', { input: before });
      await harness.poll();
      await tick();
      await harness.poll();
      assertAsked(/"docs" is not a registered/);
      for (let edit of edits) {
        harness.editRow('T-1', edit);
        await harness.settle();
        await tick();
        await harness.poll();
      }
      assert.equal(harness.pool.calls.length, 0, 'nothing runs during the pause');
      harness.editRow('T-1', { status: 'New' });
      await harness.settle();
      await tick();
      await harness.poll();
      await tick();
      assert.equal(harness.pool.calls.length, 1);
      assert.match(harness.pool.calls[0].prompt, /It is shop\./);
      assert.doesNotMatch(harness.pool.calls[0].prompt, /Or site/);
    });
  }

  it('keeps the question when the row is assigned back and claimed again with New', async () => {
    start('docs');
    await harness.poll();
    await tick();
    await harness.poll();
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    harness.editRow('T-1', { assignee: 'w1', status: 'New' });
    assert.deepEqual((await harness.poll()).claimed.map(item => item.taskId), ['T-1']);
    await tick();
    await harness.poll();
    assertAsked(/"docs" is not a registered/);
  });

  it('starts MAIN when the owner clears the project before the row shows the question', async () => {
    start('docs');
    await harness.poll();
    harness.editRow('T-1', { project: '' });
    await harness.settle();
    await tick();
    assert.equal(harness.pool.calls.length, 1);
  });

  it('starts MAIN when the owner clears the project during a pause and resumes', async () => {
    start('docs');
    await harness.poll();
    await tick();
    await harness.poll();
    harness.editRow('T-1', { status: 'Paused' });
    await harness.poll();
    harness.editRow('T-1', { project: '' });
    await harness.settle();
    harness.editRow('T-1', { status: 'In progress' });
    await harness.settle();
    await tick();
    assert.equal(harness.pool.calls.length, 1);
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

  it('starts MAIN on the owner answer', async () => {
    start('docs');
    await harness.poll();
    await tick();
    harness.service.replyToCard({
      cardId: CARD_ID,
      body: 'It belongs to shop.',
    }, {});
    await tick();
    assert.equal(harness.pool.calls.length, 1);
    assert.match(harness.pool.calls[0].prompt, /It belongs to shop/);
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
