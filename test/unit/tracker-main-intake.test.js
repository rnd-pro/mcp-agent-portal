import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTrackerHarness } from './fixtures/tracker-main-board.js';
import { documentIdOf } from '../../src/node/orchestration/main-intake.js';
import { isWakeDrivingReturn, normalizeWorkflowReturnEvent } from '../../src/iso/workflow-board.js';
import { agentPrincipal } from '../../src/node/server/principal.js';

// MAIN's tracker intake on the TEST path: a JSON task file, the board with an Agent Pool stub.
describe('MAIN tracker intake and input revisions', () => {
  let configDir;
  let previousConfigPath;
  let harness;

  before(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-intake-config-'));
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
    fs.rmSync(process.env.PORTAL_CONFIG_PATH, {
      force: true,
    });
  });

  async function startExecuteStage(service, cardId) {
    await harness.poll();
    await harness.finish(cardId, 'Plan: write one page.\nNEXT_STAGE: execute');
    await service.orchestrateWorkItem({ cardId, force: true });
    let executeRun = harness.runOf(cardId);
    assert.equal(executeRun.routing.stage, 'execute');
    assert.equal(executeRun.inputRevision, 1);
    return executeRun;
  }

  function newHarnessWithPage() {
    return createTrackerHarness({
      rows: [
        {
          id: 'T-1',
          title: 'Write the page',
          description: 'One page.',
          acceptance: 'The page exists',
        },
      ],
    });
  }

  it('keeps a running stage running when an edit changes the task, and wakes the orchestrator with the revision', async () => {
    harness = newHarnessWithPage();
    let { service } = harness;
    let cardId = 'tracker-t-1';
    let executeRun = await startExecuteStage(service, cardId);

    let stopRequests = [];
    let requestFromChild = harness.pool.proxy.requestFromChild;
    harness.pool.proxy.requestFromChild = async (server, method, payload, timeout) => {
      if (payload?.name === 'finish_task') stopRequests.push(payload.arguments.task_id);
      return requestFromChild(server, method, payload, timeout);
    };
    let callsBefore = harness.pool.calls.length;

    // Two quick edits coalesce into one revision with the final text.
    harness.editRow('T-1', { description: 'Two pages.' });
    assert.deepEqual((await harness.poll()).events, []);
    harness.editRow('T-1', { description: 'Three pages.', acceptance: 'Three pages exist' });
    assert.deepEqual((await harness.poll()).events, [], 'a new edit restarts the coalescing window');
    let applied = await harness.poll(1_500);
    assert.deepEqual(applied.events, [{ taskId: 'T-1', kind: 'requirement_change', revision: 2 }]);
    let card = service.getCard(cardId);
    assert.equal(card.body, 'Three pages.');
    assert.deepEqual(card.acceptanceCriteria, ['Three pages exist']);
    assert.equal(card.metadata.tracker.revision, 2);
    assert.equal(harness.row('T-1').notification, 'Input revision 2 received; the orchestrator answers when the running stage ends.', 'the row gets a receipt while the stage runs');

    assert.equal(harness.runOf(cardId).id, executeRun.id, 'the stage of revision 1 is still the running stage');
    assert.equal(harness.sg.get(`workflowRuns/${executeRun.id}`).status, 'running');
    assert.deepEqual(stopRequests, [], 'no task is stopped in Agent Pool');
    assert.equal(harness.pool.calls.length, callsBefore, 'no replanning turn starts');

    let wake = card.metadata.returns.find(item => item.eventId?.startsWith('input-revision-'));
    assert.equal(wake.kind, 'discovered');
    assert.equal(isWakeDrivingReturn(wake), true, 'the orchestrator is woken by the return');
    assert.equal(wake.payload.revision, 2);
    assert.equal(wake.payload.body, 'Three pages.');
    assert.deepEqual(wake.payload.acceptanceCriteria, ['Three pages exist']);
    assert.match(wake.detail, /^Task input revision 2 changed /);
    assert.match(wake.detail, /answered on the row with answer_owner/);

    assert.equal(harness.records('input_revision', cardId).at(-1).outcome, 'kept_running');
    let duplicate = await harness.dispatcher.applyEvent(cardId, {
      taskId: 'T-1',
      rowKey: '1',
      title: 'Write the page',
      status: 'In progress',
      fields: harness.row('T-1'),
    }, {
      kind: 'requirement_change',
      key: `T-1:input:2:${card.metadata.tracker.fingerprint}`,
      revision: 2,
      fingerprint: card.metadata.tracker.fingerprint,
      changed: ['acceptance', 'description'],
    });
    assert.match(duplicate.note, /^Revision 2 acknowledged/);
    assert.equal(harness.records('input_revision', cardId).length, 1, 'the revision is applied once');
    let main = service.orchestration.checkpoints.get('main');
    assert.deepEqual(main.decisions.filter(item => item.key === 'acceptance:T-1').map(item => [item.text, item.active]), [
      ['The page exists', false],
      ['Three pages exist', true],
    ]);

    await harness.finish(cardId, 'Wrote one page.');
    assert.equal(harness.sg.get(`workflowRuns/${executeRun.id}`).status, 'completed');
    assert.equal(service.getCard(cardId).columnId, 'in-progress', 'the finished stage leaves the card for the orchestrator to move');
    assert.notEqual(service.getCard(cardId).metadata.plan?.runId, executeRun.id, 'the result waits for the orchestrator decision');
    await service.reconcileWorkflowEscalations({ boardId: harness.board.id });
    let woken = harness.runOf(cardId);
    assert.notEqual(woken.id, executeRun.id, 'the orchestrator starts at the stage boundary');
    assert.equal(woken.routing.stage, 'orchestrate');
    assert.equal(woken.inputRevision, 2);
    let delivered = service.getCard(cardId).metadata.returns.find(item => item.kind === 'discovered');
    assert.ok(delivered.consumedAt, 'the orchestrator run delivers the revision once; the wake is not repeated');
  });

  it('stops a running stage on the orchestrator decision and replans the card from the current revision', async () => {
    harness = newHarnessWithPage();
    let { service } = harness;
    let cardId = 'tracker-t-1';
    let executeRun = await startExecuteStage(service, cardId);
    assert.equal(executeRun.launch.trigger, 'stage');
    assert.ok(!harness.sg.get(`workflowQueueEntries/${executeRun.admissionId}`));

    harness.editRow('T-1', { description: 'Two pages.' });
    await harness.settle();
    let liveRun = harness.runOf(cardId);
    assert.equal(harness.sg.get(`workflowRuns/${liveRun.id}`).status, 'running');

    let stop = await service.controlWorkItem({ cardId, action: 'stop', reason: 'The orchestrator replans on revision 2.' }, {
      principal: agentPrincipal({ slug: 'orchestrator' }),
    });
    assert.equal(stop.ok !== false, true, stop.reason);
    assert.equal(harness.sg.get(`workflowRuns/${liveRun.id}`).status, 'stopped');
    assert.equal(service.getCard(cardId).lifecycle, 'idle');

    await service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map(liveRun.taskIds.map(taskId => [taskId, {
      id: taskId,
      status: 'completed',
      completedAt: harness.clock.value,
      events: [{ text: 'Wrote one page.' }],
    }])));
    let stale = service.getCard(cardId);
    assert.notEqual(stale.metadata.plan?.runId, liveRun.id, 'no hand-off of the stale result');

    service.updateWorkflowBoard({ patch: { automation: { recovery: 'auto', returnWake: 'auto' } }, actor: 'test', reason: 'The orchestrator is woken by returns.' });
    await service.reconcileWorkflowEscalations({ boardId: harness.board.id });
    let replanRun = harness.runOf(cardId);
    assert.notEqual(replanRun.id, liveRun.id);
    assert.equal(replanRun.routing.stage, 'orchestrate');
    assert.equal(replanRun.inputRevision, 2);
    await service.drainWorkflowQueue(harness.board.id);
    await service.reconcileWorkflowEscalations({ boardId: harness.board.id });
    assert.equal(harness.runOf(cardId).id, replanRun.id);
    assert.equal(harness.pool.calls.length, 3);
  });

  it('hands the orchestrator a brief naming both revisions when the drive boundary starts it', async () => {
    harness = newHarnessWithPage();
    let { service } = harness;
    let cardId = 'tracker-t-1';
    let executeRun = await startExecuteStage(service, cardId);
    harness.editRow('T-1', { description: 'Two pages.', acceptance: 'Two pages exist' });
    await harness.settle();
    assert.equal(harness.runOf(cardId).id, executeRun.id, 'the stage of revision 1 keeps running');

    service.updateWorkflowBoard({ patch: { automation: { recovery: 'auto', returnWake: 'auto' } }, actor: 'test', reason: 'The orchestrator is woken by returns.' });
    let callsBefore = harness.pool.calls.length;
    await service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map(executeRun.taskIds.map(taskId => [taskId, {
      id: taskId,
      status: 'completed',
      completedAt: harness.clock.value,
      events: [{ text: 'Wrote one page.' }],
    }])), { drive: true });

    assert.equal(harness.sg.get(`workflowRuns/${executeRun.id}`).status, 'completed');
    assert.equal(harness.pool.calls.length, callsBefore + 1, 'the drive boundary starts one orchestrator turn');
    let brief = harness.pool.calls.at(-1).prompt;
    let stale = service.getCard(cardId).metadata.returns.find(item => item.runId === executeRun.id);
    assert.deepEqual(stale.payload, { staleRevision: { runInputRevision: 1, currentRevision: 2 } }, 'the stale completion carries its revisions in the payload');
    assert.match(brief, /input revision 1; the task is now at revision 2/, 'the brief names the revision the stage worked on and the current one');
    assert.match(brief, /Task input revision 2 changed/, 'the brief carries the revision wake');
    assert.match(brief, /answer_owner/);
  });

  function injectRoutedCompletion(cardId, runId, { payload = null } = {}) {
    let card = harness.service.getCard(cardId);
    let returnEvent = normalizeWorkflowReturnEvent({
      kind: 'completed',
      detail: 'This run worked on input revision 1; the task is now at revision 2. The result stands, needs rework, or is replanned: decide.',
      payload,
    }, { correlationId: cardId, eventId: 'routed-completion-1', routed: true, runId, now: harness.clock.value });
    harness.sg.commit([
      {
        op: 'set',
        path: `workflowCards/${cardId}`,
        value: {
          ...card,
          metadata: { ...card.metadata, returns: [...(card.metadata.returns ?? []), returnEvent] },
        },
      },
    ]);
  }

  it('does not treat a completed return that only mentions an input revision as a stale-revision return', async () => {
    harness = newHarnessWithPage();
    let { service } = harness;
    let cardId = 'tracker-t-1';
    await harness.poll();
    await harness.finish(cardId, 'Plan: write one page.\nNEXT_STAGE: execute');
    injectRoutedCompletion(cardId, harness.runOf(cardId).id);
    await service.orchestrateWorkItem({ cardId, force: true });
    let executePrompt = harness.pool.calls.at(-1).prompt;
    assert.equal(harness.runOf(cardId).routing.stage, 'execute');
    assert.match(executePrompt, /input revision 1; the task is now at revision 2/, 'the unmarked return is an ordinary intermediate return');
  });

  it('keeps a marked stale-revision return out of the execute prompt', async () => {
    harness = newHarnessWithPage();
    let { service } = harness;
    let cardId = 'tracker-t-1';
    await harness.poll();
    await harness.finish(cardId, 'Plan: write one page.\nNEXT_STAGE: execute');
    injectRoutedCompletion(cardId, harness.runOf(cardId).id, { payload: { staleRevision: { runInputRevision: 1, currentRevision: 2 } } });
    await service.orchestrateWorkItem({ cardId, force: true });
    let executePrompt = harness.pool.calls.at(-1).prompt;
    assert.equal(harness.runOf(cardId).routing.stage, 'execute');
    assert.doesNotMatch(executePrompt, /input revision 1; the task is now at revision 2/, 'the stale completion is not in the execute prompt');
  });

  it('keeps the revision wake and the stale completion out of every prompt after the orchestrator brief', async () => {
    harness = newHarnessWithPage();
    let { service } = harness;
    let cardId = 'tracker-t-1';
    let executeRun = await startExecuteStage(service, cardId);
    harness.editRow('T-1', { description: 'Two pages.', acceptance: 'Two pages exist' });
    await harness.settle();

    service.updateWorkflowBoard({ patch: { automation: { recovery: 'auto', returnWake: 'auto' } }, actor: 'test', reason: 'The orchestrator is woken by returns.' });
    await service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map(executeRun.taskIds.map(taskId => [taskId, {
      id: taskId,
      status: 'completed',
      completedAt: harness.clock.value,
      events: [{ text: 'Wrote one page.' }],
    }])), { drive: true });
    let orchestrateBrief = harness.pool.calls.at(-1).prompt;
    assert.match(orchestrateBrief, /input revision 1; the task is now at revision 2/);

    await harness.finish(cardId, 'Plan: write two pages.\nNEXT_STAGE: execute');
    let callsBefore = harness.pool.calls.length;
    await service.orchestrateWorkItem({ cardId, force: true });
    assert.equal(harness.pool.calls.length, callsBefore + 1, 'the decided plan starts the next stage');
    let executePrompt = harness.pool.calls.at(-1).prompt;
    assert.equal(harness.runOf(cardId).routing.stage, 'execute');
    assert.doesNotMatch(executePrompt, /Intermediate child returns/, 'the execute prompt carries no return block');
    assert.doesNotMatch(executePrompt, /input revision 1; the task is now at revision 2/, 'the stale completion is not repeated');
    assert.doesNotMatch(executePrompt, /Task input revision 2 changed/, 'the revision wake is not repeated');
  });

  it('writes the orchestrator answer to the row notification without changing the status or the claim', async () => {
    harness = newHarnessWithPage();
    let { service } = harness;
    let cardId = 'tracker-t-1';
    await startExecuteStage(service, cardId);

    harness.editRow('T-1', { description: 'One page. Should it be in English?' });
    await harness.settle();
    let before = service.getCard(cardId);
    let claimBefore = harness.row('T-1').claim;
    assert.ok(claimBefore, 'the row is claimed by this worker');

    let answer = service.answerOwner({ cardId, body: 'Yes, in English.' }, {});
    assert.equal(answer.ok, true, answer.error ?? answer.reason);
    await harness.poll();

    let row = harness.row('T-1');
    assert.equal(row.notification, 'Yes, in English.');
    assert.equal(row.status, 'In progress');
    assert.equal(row.claim, claimBefore);
    let after = service.getCard(cardId);
    assert.equal(after.columnId, before.columnId);
    assert.equal(after.metadata.ownerAnswer.text, 'Yes, in English.');
  });

  it('keeps a closed result of an older revision off the row and replans the card when the edit settles', async () => {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-2',
          title: 'Fix the footer',
          description: 'Align it.',
        },
      ],
    });
    let { service, sg } = harness;
    await harness.poll();
    let cardId = 'tracker-t-2';
    await harness.finish(cardId, 'Plan: align it.\nNEXT_STAGE: execute');
    sg.commit([
      {
        op: 'set',
        path: `workflowChecks/${cardId}`,
        value: {
          cardId,
          checks: {
            audit: { status: 'passed', signedBy: 'auditor' },
          },
        },
      },
    ], 'test');
    // The board closes revision 1 while the owner's edit is still settling.
    harness.editRow('T-2', { description: 'Align it and add the year.' });
    harness.moveCard(cardId, 'done');
    let stale = await harness.poll();
    assert.deepEqual(stale.finished, []);
    assert.equal(harness.alerts.at(-1).reason, 'stale_result');
    assert.equal(harness.row('T-2').status, 'In progress');

    let callsBefore = harness.pool.calls.length;
    let settled = await harness.poll(1_500);
    assert.deepEqual(settled.events, [{ taskId: 'T-2', kind: 'requirement_change', revision: 2 }]);
    let card = service.getCard(cardId);
    assert.notEqual(card.columnId, 'done', 'the closed card is replanned');
    assert.equal(harness.records('input_revision', cardId).at(-1).outcome, 'replan');
    assert.deepEqual(harness.records('input_revision', cardId).at(-1).clearedChecks, ['audit']);
    assert.equal(sg.get(`workflowChecks/${cardId}`).checks.audit, undefined, 'the audit of revision 1 no longer counts');
    assert.equal(harness.pool.calls.length, callsBefore + 1, 'the replanning turn starts');
    assert.equal(harness.runOf(cardId).inputRevision, 2);
    assert.equal(harness.row('T-2').status, 'In progress');
  });

  it('reopens a card closed during an edit even while its run still ends, and tells the orchestrator which revision it worked on', async () => {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-7',
          title: 'Fix the header',
          description: 'Align it.',
        },
      ],
    });
    await harness.poll();
    let cardId = 'tracker-t-7';
    harness.editRow('T-7', { description: 'Align it and add the logo.' });
    harness.moveCard(cardId, 'done');
    await harness.settle();
    assert.equal(harness.service.getCard(cardId).columnId, 'ready');
    assert.equal(harness.row('T-7').status, 'In progress');
    let run = harness.runOf(cardId);
    let request = harness.service.requestWorkflowStage({
      cardId, runId: run.id, stage: 'execute', plan: 'Align it.',
    }, {
      principal: agentPrincipal({ slug: run.roleRouting.agent }),
      verifiedTaskId: run.taskIds[0],
    });
    assert.equal(request.ok, false, 'the old scope cannot authorize execution');
    assert.equal(request.reason, 'stage_authority_mismatch');
    await harness.finish(cardId, 'Plan: align it.');
    assert.equal(harness.records('runtime_reconcile', cardId).at(-1).fenced, undefined, 'the board does not fence the run');
    assert.equal(harness.runOf(cardId).status, 'completed');
    assert.ok(harness.service.getCard(cardId).metadata.returns.some(item => item.kind === 'discovered' && item.payload?.revision === 2), 'the orchestrator is woken with revision 2');
    assert.equal(harness.service.getCard(cardId).columnId, 'ready', 'the orchestrator decides on the result first');
    assert.equal((await harness.poll()).finished.length, 0);
  });

  it('ignores drafts and its own row writes; pause, resume and cancellation map existing statuses', async () => {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-3',
          title: 'Draft idea',
          status: 'Draft',
        },
        {
          id: 'T-4',
          title: 'Rename the job',
          description: 'Use the new name.',
        },
      ],
    });
    let { service } = harness;
    let first = await harness.poll();
    assert.deepEqual(first.claimed.map(item => item.taskId), ['T-4']);
    assert.equal(harness.events(event => event.cardId === 'tracker-t-3').length, 0, 'a draft starts nothing');
    let cardId = 'tracker-t-4';
    let eventsBefore = harness.events().length;
    // The queue's own writes (status, session, claim, acknowledgements) are no events.
    let quiet = await harness.settle();
    assert.deepEqual(quiet.events, []);
    assert.equal(harness.events().length, eventsBefore);

    harness.editRow('T-4', { status: 'Draft' });
    assert.deepEqual((await harness.poll()).events.map(item => item.kind), ['pause']);
    assert.ok(service.getCard(cardId).blockers.includes('Paused in the tracker.'));
    assert.match(harness.row('T-4').notification, /^Paused by w1/);
    assert.deepEqual((await harness.poll()).events, [], 'a pause is applied once');

    harness.editRow('T-4', { status: 'In progress' });
    assert.deepEqual((await harness.poll()).events.map(item => item.kind), ['resume']);
    assert.equal(service.getCard(cardId).blockers.includes('Paused in the tracker.'), false);

    harness.editRow('T-4', { status: 'Cancelled' });
    let cancelled = await harness.poll();
    assert.deepEqual(cancelled.events.map(item => item.kind), ['cancellation']);
    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'rejected');
    assert.equal(card.metadata.resolution.status, 'cancelled');
    assert.equal(harness.row('T-4').claim, '');
    assert.match(harness.row('T-4').notification, /^Cancelled by w1/);
    harness.editRow('T-4', { status: 'Ready' });
    let later = await harness.poll();
    assert.deepEqual(later.claimed, []);
    assert.deepEqual(later.skipped.filter(item => item.taskId === 'T-4').map(item => item.reason), ['already_cancelled']);
  });

  function harnessOfTwo(rows = {}) {
    return createTrackerHarness({
      rows: ['T-1', 'T-2'].map(id => ({
        id,
        title: `Work on ${id}`,
        ...rows[id],
      })),
    });
  }

  it('cancels a running or waiting task whose rejected row went to the history tab, without writing a row', async () => {
    harness = harnessOfTwo();
    let { service } = harness;
    await harness.poll();
    harness.moveCard('tracker-t-2', 'needs-decision');
    await harness.poll();
    assert.equal(harness.row('T-2').status, 'Waiting for user');
    let writes = 0;
    harness.archiveRow('T-1', { status: 'Rejected' });
    harness.archiveRow('T-2', { status: 'rejected' });
    let before = structuredClone(harness.archived);
    let update = harness.source.updateRow;
    harness.source.updateRow = (...args) => {
      writes += 1;
      return update(...args);
    };

    let result = await harness.poll();
    let later = await harness.poll();

    assert.deepEqual(result.events.map(item => [item.taskId, item.kind]), [['T-1', 'cancellation'], ['T-2', 'cancellation']]);
    assert.deepEqual([...result.finished, ...later.finished, ...later.events], []);
    for (let cardId of ['tracker-t-1', 'tracker-t-2']) {
      assert.equal(service.getCard(cardId).columnId, 'rejected');
      assert.equal(service.getCard(cardId).metadata.resolution.status, 'cancelled');
    }
    assert.equal(harness.alerts.some(alert => alert.reason === 'task_done'), false);
    assert.equal(writes, 0);
    assert.deepEqual(harness.archived, before);
  });

  it('keeps a task without a row open until the history tab can be read', async () => {
    harness = harnessOfTwo();
    await harness.poll();
    harness.archiveRow('T-1', { status: 'Rejected' });
    let read = harness.source.listWithHistory;
    harness.source.listWithHistory = async () => {
      let { rows, history } = await read();
      return {
        rows,
        history: {
          ...history,
          state: 'unreadable',
        },
      };
    };
    harness.moveCard('tracker-t-1', 'done');
    assert.deepEqual((await harness.poll()).finished, []);
    assert.deepEqual(harness.alerts.map(alert => alert.reason), ['history_unreadable']);
    harness.source.listWithHistory = read;
    assert.deepEqual((await harness.poll()).events.map(item => [item.taskId, item.kind]), [['T-1', 'cancellation']]);
  });

  it('completes a running task whose done row went to the history tab', async () => {
    harness = harnessOfTwo();
    await harness.poll();
    harness.archiveRow('T-1', { status: 'Completed' });
    let result = await harness.poll();
    assert.deepEqual(result.events.map(item => [item.taskId, item.kind]), [['T-1', 'completion']]);
    assert.equal(harness.service.getCard('tracker-t-1').columnId, 'done');
    assert.equal(harness.service.getCard('tracker-t-1').metadata.resolution.status, 'completed');
  });

  it('only reports a rejected history row while the task has a second row', async () => {
    harness = harnessOfTwo();
    await harness.poll();
    harness.archiveRow('T-1', { status: 'Rejected' }, { keep: true });
    harness.archiveRow('T-2', { status: 'Rejected' }, { keep: true });
    harness.archiveRow('T-2', { status: 'Rejected' });

    let result = await harness.poll();

    assert.deepEqual(result.events, []);
    assert.deepEqual(harness.alerts.map(alert => [alert.reason, alert.taskId]), [
      ['history_conflict', 'T-1'],
      ['history_conflict', 'T-2'],
    ]);
    for (let cardId of ['tracker-t-1', 'tracker-t-2']) assert.notEqual(harness.service.getCard(cardId).columnId, 'rejected');
  });

  it('keeps a link to a rejected task apart from one to a done task', async () => {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-1',
          title: 'Dropped',
        },
        {
          id: 'T-2',
          title: 'Finished',
        },
        {
          id: 'T-3',
          title: 'Later dropped',
        },
      ],
    });
    await harness.poll();
    harness.moveCard('tracker-t-1', 'rejected');
    harness.moveCard('tracker-t-2', 'done');
    let { rows } = JSON.parse(fs.readFileSync(harness.file, 'utf8'));
    fs.writeFileSync(harness.file, JSON.stringify({
      rows: [
        ...rows,
        {
          ...rows[0],
          id: 'T-4',
          title: 'Refers to the others',
          status: 'Ready',
          claim: '',
          session: '',
          notification: '',
          related: 'T-1, T-2, T-3',
        },
      ],
    }));
    await harness.poll();
    let links = () => Object.fromEntries(harness.service.orchestration.checkpoints.get('main').dependencies
      .filter(item => item.from.taskId === 'T-4').map(item => [item.to.taskId, item.status]));
    let recorded = harness.records('dependency', 'tracker-t-4');
    assert.deepEqual(recorded.map(item => [item.to.taskId, item.resolved, item.rejected]).slice(0, 3), [
      ['T-1', false, true],
      ['T-2', true, undefined],
      ['T-3', false, undefined],
    ]);
    harness.moveCard('tracker-t-3', 'rejected');
    harness.service.orchestration.consolidatePending();
    assert.deepEqual(links(), {
      'T-1': 'rejected',
      'T-2': 'resolved',
      'T-3': 'rejected',
    });
    assert.ok(harness.events(event => event.cardId === 'tracker-t-4').some(event => event.reason === 'T-3 was rejected; T-4 gets no result from it.'));
  });

  it('closes a paused or running card into Done when the tracker row is marked Done instead of resuming it', async () => {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-4B',
          title: 'Finish manually outside portal',
          description: 'Owner completes locally and marks Done.',
        },
      ],
    });
    let { service } = harness;
    await harness.poll();
    let cardId = 'tracker-t-4b';
    harness.editRow('T-4B', { status: 'Paused' });
    assert.deepEqual((await harness.poll()).events.map(item => item.kind), ['pause']);
    assert.ok(service.getCard(cardId).blockers.includes('Paused in the tracker.'));

    harness.editRow('T-4B', { status: 'Done' });
    let completed = await harness.poll();
    assert.deepEqual(completed.events.map(item => item.kind), ['completion']);
    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'done');
    assert.equal(card.lifecycle, 'idle');
    assert.deepEqual(card.blockers, []);
    assert.equal(card.metadata.resolution.status, 'completed');
    assert.equal(harness.row('T-4B').status, 'Done');
    assert.equal(harness.row('T-4B').claim, '');
    assert.match(harness.row('T-4B').notification, /^Completed in the tracker; closed by w1/);

    // Polling again does not re-claim or emit duplicate events.
    let after = await harness.poll();
    assert.deepEqual(after.events, []);
    assert.deepEqual(after.claimed, []);
  });

  it('releases a reassigned task and takes it back only through a fresh claim', async () => {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-5',
          title: 'Update the index',
          description: 'Add the new pages.',
        },
      ],
    });
    let { service } = harness;
    await harness.poll();
    let cardId = 'tracker-t-5';
    let firstClaim = harness.row('T-5').claim;
    harness.editRow('T-5', { assignee: 'w2' });
    let released = await harness.poll();
    assert.deepEqual(released.events.map(item => item.kind), ['reassignment']);
    assert.equal(harness.row('T-5').claim, firstClaim, 'the running stage has not stopped yet');
    await harness.suspend(cardId);
    await harness.poll();
    assert.equal(harness.row('T-5').claim, '');
    assert.ok(service.getCard(cardId).blockers.some(blocker => blocker.startsWith('Reassigned in the tracker')));

    harness.editRow('T-5', { assignee: 'w1' });
    let back = await harness.poll();
    assert.deepEqual(back.claimed.map(item => item.taskId), ['T-5']);
    assert.notEqual(harness.row('T-5').claim, firstClaim, 'a new claim');
    assert.equal(service.getCard(cardId).blockers.some(blocker => blocker.startsWith('Reassigned in the tracker')), false);
    assert.equal(harness.records('intake', cardId).filter(record => record.kind === 'ready').length, 2, 'MAIN takes it again with the new claim');
  });

  it('answers an open decision when the owner changes the status of a waiting task', async () => {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-8',
          title: 'Pick the font',
          description: 'Serif or not.',
        },
      ],
    });
    await harness.poll();
    let cardId = 'tracker-t-8';
    await harness.finish(cardId, 'Plan: ask the owner.');
    harness.moveCard(cardId, 'needs-decision');
    await harness.poll();
    assert.equal(harness.row('T-8').status, 'Waiting for user');
    assert.deepEqual((await harness.poll()).events, [], 'its own waiting status is no event');
    harness.editRow('T-8', { status: 'In progress' });
    assert.deepEqual((await harness.poll()).events, [], 'a status that starts nothing is no answer');
    assert.equal(harness.row('T-8').status, 'Waiting for user');
    harness.editRow('T-8', { status: 'New' });
    let answered = await harness.poll();
    assert.deepEqual(answered.events.map(item => item.kind), ['owner_response']);
    let card = harness.service.getCard(cardId);
    assert.match(card.metadata.humanAnswer.answer, /^Tracker owner response on row 1 \(revision 1\): the status was set to "New"/);
    assert.equal(harness.records('intake', cardId).filter(record => record.kind === 'owner_response').length, 1);
  });

  it('keeps the work revision when an owner answer only adds Input Context, and replans when the description changes', async () => {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-9',
          title: 'Tidy the index',
          description: 'Add the new pages.',
          notes: '',
        },
      ],
      contextFields: ['notes'],
    });
    await harness.poll();
    let cardId = 'tracker-t-9';
    await harness.finish(cardId, 'Plan: ask the owner which template to use.');
    harness.moveCard(cardId, 'needs-decision');
    await harness.poll();
    let before = harness.service.getCard(cardId);
    let workRevision = before.metadata.tracker.workRevision ?? before.metadata.tracker.revision;

    harness.editRow('T-9', { notes: 'Use the 2026 template.' });
    assert.deepEqual((await harness.poll()).events, []);
    let answered = await harness.poll(1_500);
    assert.deepEqual(answered.events.map(item => item.kind), ['owner_response']);
    let card = harness.service.getCard(cardId);
    assert.equal(card.metadata.tracker.workRevision ?? card.metadata.tracker.revision, workRevision,
      'the work revision is unchanged, so an audit approval of the unchanged diff stays valid');
    assert.equal(card.columnId, before.columnId, 'the card is not replanned');
    assert.match(card.body, /notes: Use the 2026 template\./, 'the context reaches the card');
    assert.match(card.metadata.humanAnswer.answer, /Tracker owner response on row 1/);

    harness.editRow('T-9', { description: 'Add the new pages and the sitemap.' });
    await harness.poll();
    await harness.poll(1_500);
    let changed = harness.service.getCard(cardId);
    assert.notEqual(changed.metadata.tracker.workRevision ?? changed.metadata.tracker.revision, workRevision,
      'a changed description is a work change');
  });

  it('names the result document of the row on the card, and a new document when the row names another', async () => {
    let first = '1FirstResultDocument_abcdefghijkl';
    let second = '1SecondResultDocument_abcdefghijk';
    // Only an allowed document takes a result (doc-result-delivery.js); without the list the card is parked.
    fs.writeFileSync(process.env.PORTAL_CONFIG_PATH, JSON.stringify({
      plugins: {
        'google-workspace': {
          resultDelivery: {
            allow: {
              files: [
                first,
                second,
              ],
            },
          },
        },
      },
    }));
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-11',
          title: 'Write the summary',
          description: 'Into the shared document.',
          result: `https://docs.google.com/document/d/${first}/edit?tab=t.0`,
        },
        {
          id: 'T-12',
          title: 'Answer on the row only',
          description: 'No document.',
        },
      ],
    });
    let { service } = harness;
    await harness.poll();
    let document = service.getCard('tracker-t-11').metadata.resultDocument;
    assert.equal(document.documentId, first);
    assert.equal(document.inputRevision, 1, 'the first delegation already took the baseline of the document');
    assert.equal(service.getCard('tracker-t-12').metadata.resultDocument, undefined, 'a row without a document names none');
    let named = harness.records('decision', 'tracker-t-11').filter(record => record.key === 'result:T-11');
    assert.equal(named.length, 1);
    assert.match(named[0].text, new RegExp(first));

    harness.editRow('T-11', { result: second });
    await harness.settle();
    document = service.getCard('tracker-t-11').metadata.resultDocument;
    assert.equal(document.documentId, second);
    assert.equal(harness.runOf('tracker-t-11').inputRevision, 1, 'the running stage keeps its revision until the orchestrator decides');
    await harness.finish('tracker-t-11', 'Wrote the summary.');
    let fenced = service.getCard('tracker-t-11');
    assert.notEqual(harness.row('T-11').status, 'Done', 'the result of the older revision does not close the row');
    assert.equal(fenced.metadata.returns.find(item => item.kind === 'discovered').consumedAt, undefined, 'the orchestrator wake stays queued');
  });

  it('reads a document id from a Docs link or a bare id and nothing else', () => {
    assert.equal(documentIdOf('https://docs.google.com/document/d/1AbcDefGhiJklMnoPqr_stu-vwx/edit'), '1AbcDefGhiJklMnoPqr_stu-vwx');
    assert.equal(documentIdOf('1AbcDefGhiJklMnoPqr_stu-vwx'), '1AbcDefGhiJklMnoPqr_stu-vwx');
    assert.equal(documentIdOf('see the doc'), null);
    assert.equal(documentIdOf(''), null);
  });

  it('applies a priority change without fencing the running stage', async () => {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-6',
          title: 'Tune the cache',
          description: 'Shorter TTL.',
          priority: 'normal',
        },
      ],
    });
    let { service } = harness;
    await harness.poll();
    let cardId = 'tracker-t-6';
    harness.editRow('T-6', { priority: 'high' });
    let changed = await harness.settle();
    assert.deepEqual(changed.events, [{ taskId: 'T-6', kind: 'priority', revision: 2 }]);
    let card = service.getCard(cardId);
    assert.equal(card.priority, 'high');
    assert.equal(card.metadata.tracker.revision, 2);
    assert.equal(card.metadata.tracker.workRevision, 1);
    await harness.finish(cardId, 'Plan: shorten the TTL.\nNEXT_STAGE: execute');
    assert.equal(harness.records('runtime_reconcile', cardId).at(-1).fenced, undefined);
    assert.equal(service.getCard(cardId).columnId, 'in-progress', 'the plan is handed to execution');
  });
});
