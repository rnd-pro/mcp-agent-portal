import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTrackerHarness } from './fixtures/tracker-main-board.js';
import { documentIdOf } from '../../src/node/orchestration/main-intake.js';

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

  it('acknowledges an edit made while a stage runs once, stops the obsolete stage and returns only the current revision', async () => {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-1',
          title: 'Write the page',
          description: 'One page.',
          acceptance: 'The page exists',
        },
      ],
    });
    let { service } = harness;
    await harness.poll();
    let cardId = 'tracker-t-1';
    assert.equal(harness.runOf(cardId).inputRevision, 1);
    assert.deepEqual(harness.records('intake', cardId).map(record => `${record.kind}@${record.revision}`), ['ready@1']);
    await harness.finish(cardId, 'Plan: write one page.');
    await service.orchestrateWorkItem({ cardId, force: true });
    let executeRun = harness.runOf(cardId);
    assert.equal(executeRun.routing.stage, 'execute');
    assert.equal(executeRun.inputRevision, 1);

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
    assert.match(harness.row('T-1').notification, /^Revision 2 acknowledged by w1: the running stage of the older revision is stopped/);

    // The obsolete stage of revision 1 is stopped at once and only the replanning turn starts.
    assert.ok(executeRun.taskIds.every(taskId => stopRequests.includes(taskId)), 'the running task is stopped in Agent Pool');
    assert.equal(harness.sg.get(`workflowRuns/${executeRun.id}`).status, 'stopped');
    let replanRun = harness.runOf(cardId);
    assert.notEqual(replanRun.id, executeRun.id);
    assert.equal(replanRun.inputRevision, 2);
    assert.equal(harness.pool.calls.length, callsBefore + 1, 'only the replanning turn starts');

    // A duplicate delivery of the same event changes nothing.
    assert.deepEqual((await harness.poll()).events, []);
    let event = {
      kind: 'requirement_change',
      key: `T-1:input:2:${card.metadata.tracker.fingerprint}`,
      revision: 2,
      fingerprint: card.metadata.tracker.fingerprint,
      changed: ['acceptance', 'description'],
    };
    let task = {
      taskId: 'T-1',
      rowKey: '1',
      title: 'Write the page',
      status: 'In progress',
      fields: harness.row('T-1'),
    };
    let again = await harness.dispatcher.applyEvent(cardId, task, event);
    assert.match(again.note, /^Revision 2 acknowledged/);
    assert.equal(harness.records('input_revision', cardId).length, 1, 'the revision is applied once');
    assert.equal(harness.records('intake', cardId).filter(record => record.kind === 'requirement_change').length, 1);

    // A late result of the stopped stage changes nothing: no hand-off, no return, nothing on the row.
    await service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map(executeRun.taskIds.map(taskId => [taskId, {
      id: taskId,
      status: 'completed',
      completedAt: harness.clock.value,
      events: [{ text: 'Wrote one page.' }],
    }])));
    card = service.getCard(cardId);
    assert.equal(card.metadata.plan, undefined, 'no hand-off of the stale result');
    assert.equal((card.metadata.returns ?? []).some(item => item.runId === executeRun.id), false, 'no return minted for the stale result');
    assert.equal((await harness.poll()).finished.length, 0);
    assert.equal(harness.row('T-1').status, 'In progress');
    assert.equal(harness.runOf(cardId).id, replanRun.id);

    await harness.finish(cardId, 'Plan: write three pages.');
    harness.moveCard(cardId, 'done');
    let closed = await harness.poll();
    assert.deepEqual(closed.finished, [{ taskId: 'T-1', state: 'done' }]);
    assert.equal(harness.row('T-1').status, 'Done');
    assert.deepEqual(harness.records('delivery', cardId).map(record => record.revision), [2]);
    let main = service.orchestration.checkpoints.get('main');
    assert.equal(main.commitments.find(item => item.key === 'deliver:T-1').status, 'done');
    assert.deepEqual(main.decisions.filter(item => item.key === 'acceptance:T-1').map(item => [item.text, item.active]), [
      ['The page exists', false],
      ['Three pages exist', true],
    ]);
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
    await harness.finish(cardId, 'Plan: align it.');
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

  it('reopens a card closed during an edit even while its run still ends, and fences that run', async () => {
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
    await harness.finish(cardId, 'Plan: align it.');
    assert.deepEqual(harness.records('runtime_reconcile', cardId).at(-1).fenced, { runRevision: 1, cardRevision: 2 });
    assert.equal(harness.service.getCard(cardId).columnId, 'ready');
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
    let answered = await harness.poll();
    assert.deepEqual(answered.events.map(item => item.kind), ['owner_response']);
    let card = harness.service.getCard(cardId);
    assert.match(card.metadata.humanAnswer.answer, /^Tracker owner response on row 1 \(revision 1\): the status was set to "In progress"/);
    assert.equal(harness.records('intake', cardId).filter(record => record.kind === 'owner_response').length, 1);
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
    assert.equal(document.inputRevision, 2, 'the replanned revision takes the baseline of the new document');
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
    await harness.finish(cardId, 'Plan: shorten the TTL.');
    assert.equal(harness.records('runtime_reconcile', cardId).at(-1).fenced, undefined);
    assert.equal(service.getCard(cardId).columnId, 'in-progress', 'the plan is handed to execution');
  });
});
