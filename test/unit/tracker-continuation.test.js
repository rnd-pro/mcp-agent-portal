import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTrackerHarness } from './fixtures/tracker-main-board.js';
import { trackerBudget } from './fixtures/tracker-host.js';
import { createBoardDispatcher } from '../../src/node/tracker-queue/board-dispatcher.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';

const TASK_ID = 'T-1';
const CARD_ID = 'tracker-t-1';
const START_DATE = '2026-01-05';

// "New" starts or continues a task: one card per task, one run per request.
describe('continuing a tracker task', () => {
  let configDir;
  let previousConfigPath;
  let harness;

  before(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-continuation-'));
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

  function createHarness({ row = {}, dir, queueOptions = {} } = {}) {
    let created = createTrackerHarness({
      dir,
      rows: [
        {
          id: TASK_ID,
          title: 'Write the page',
          description: 'One page.',
          notes: '',
          status: 'New',
          start: '',
          progress: '',
          ...row,
        },
      ],
      contextFields: ['notes'],
      autoStatuses: ['new'],
      queueOptions: {
        fields: {
          notification: 'notification',
          output: 'output',
          startedAt: 'start',
          progress: 'progress',
        },
        eligibleStatuses: ['New'],
        donePatch: {
          status: 'Ready for Review',
        },
        ...queueOptions,
      },
    });
    created.service.updateWorkflowBoard({
      patch: {
        automation: {
          recovery: 'auto',
          returnWake: 'auto',
        },
      },
      actor: 'test',
      reason: 'The orchestrator is woken by returns.',
    });
    return created;
  }

  async function restart(queueOptions = {}) {
    await harness.close();
    harness = createHarness({
      dir: harness.dir,
      queueOptions,
    });
  }

  async function boardTick() {
    let filter = {
      boardId: harness.board.id,
    };
    await harness.service.reconcileWorkflowEscalations(filter);
    await harness.service.reconcileWorkflowAdmissions(filter);
  }

  function runCount(cardId = CARD_ID) {
    return harness.service.getRunsForCard(cardId).length;
  }

  function cardIds() {
    return Object.keys(harness.sg.get('workflowCards') ?? {});
  }

  function lastPrompt() {
    return harness.pool.calls.at(-1).prompt;
  }

  function journalFile() {
    let dir = path.join(harness.dir, 'queue');
    return path.join(dir, fs.readdirSync(dir).find(name => name.endsWith('.json')));
  }

  async function repeatPolls() {
    for (let count = 0; count < 3; count++) {
      await harness.poll();
      await boardTick();
    }
  }

  async function finishTask() {
    await harness.finish(CARD_ID, 'Plan: write it.');
    harness.moveCard(CARD_ID, 'done');
    await harness.poll();
    assert.equal(harness.row(TASK_ID).status, 'Ready for Review');
  }

  async function askOwner(question) {
    await harness.finish(CARD_ID, `WORKFLOW_RESULT: needs_human\nWORKFLOW_DETAIL: ${question}`);
    await boardTick();
    await harness.poll();
    assert.equal(harness.row(TASK_ID).status, 'Waiting for user');
  }

  it('reopens the card of a finished task once when only its status returns to New', async () => {
    harness = createHarness();
    await harness.poll();
    let startDate = harness.row(TASK_ID).start;
    assert.ok(startDate);
    await finishTask();
    await repeatPolls();
    assert.equal(runCount(), 1, 'the row Portal finished is not a request');

    harness.editRow(TASK_ID, { status: 'New' });
    let reopened = await harness.poll();
    assert.deepEqual(reopened.claimed.map(item => item.sessionId), [CARD_ID]);
    assert.equal(harness.row(TASK_ID).status, 'In progress');
    assert.equal(harness.row(TASK_ID).start, startDate);
    assert.deepEqual(cardIds(), [CARD_ID]);
    await repeatPolls();
    await restart();
    await repeatPolls();
    assert.equal(runCount(), 2, 'one new run beside the first one');

    await finishTask();
    await repeatPolls();
    assert.equal(runCount(), 2, 'the second result does not start a third run');
  });

  it('reopens a finished or cancelled task with the current text', async () => {
    harness = createHarness();
    await harness.poll();
    await finishTask();
    harness.editRow(TASK_ID, { status: 'New', notes: 'Approved, implement it.' });
    await harness.poll();
    assert.match(lastPrompt(), /Approved, implement it\./);

    harness.editRow(TASK_ID, { status: 'Cancelled' });
    await harness.poll();
    assert.equal(harness.service.getCard(CARD_ID).columnId, 'rejected');
    harness.editRow(TASK_ID, { status: 'New', notes: 'Continue after all.' });
    await harness.poll();
    assert.match(lastPrompt(), /Continue after all\./);
    await repeatPolls();
    assert.equal(harness.pool.calls.length, 3);
    assert.deepEqual(cardIds(), [CARD_ID]);
  });

  it('reopens once through a restart between the claim and the dispatch, and through a lost dispatch record', async () => {
    harness = createHarness();
    await harness.poll();
    await finishTask();
    await restart({
      startsHeld: () => true,
    });
    harness.editRow(TASK_ID, { status: 'New' });
    await harness.poll();
    assert.equal(runCount(), 1);
    let claimed = fs.readFileSync(journalFile(), 'utf8');
    assert.equal(JSON.parse(claimed).tasks[TASK_ID].state, 'claimed');

    await restart();
    await harness.poll();
    assert.equal(runCount(), 2);
    // The process ended after the board started the run and before the journal recorded it.
    fs.writeFileSync(journalFile(), claimed);
    await harness.poll();
    await repeatPolls();
    assert.equal(runCount(), 2);
  });

  it('says on the row why a finished task cannot continue when its card is gone', async () => {
    harness = createHarness();
    await harness.poll();
    await finishTask();
    harness.sg.commit([
      {
        op: 'delete',
        path: `workflowCards/${CARD_ID}`,
      },
    ], 'test');
    harness.editRow(TASK_ID, { status: 'New' });
    await harness.poll();
    assert.deepEqual(cardIds(), []);
    assert.equal(harness.row(TASK_ID).status, 'Waiting for user');
    assert.match(harness.row(TASK_ID).notification, /its card was not found here/);
  });

  it('asks on the row instead of creating a card for a task that was started elsewhere', async () => {
    harness = createHarness({
      row: {
        start: START_DATE,
        progress: '60%',
      },
    });
    let first = await harness.poll();
    assert.deepEqual(first.skipped.map(item => item.reason), ['card_unrecognised']);
    let asked = harness.row(TASK_ID);
    assert.equal(asked.status, 'Waiting for user');
    assert.match(asked.notification, /its card was not found here.*clear "start"/);
    assert.equal(asked.claim, '');
    assert.equal(asked.start, START_DATE);
    assert.equal(asked.progress, '60%');
    await repeatPolls();
    assert.deepEqual(harness.row(TASK_ID), asked, 'it asks once');

    harness.editRow(TASK_ID, { status: 'New' });
    await harness.poll();
    assert.equal(harness.row(TASK_ID).status, 'Waiting for user');
    assert.deepEqual(cardIds(), [], 'the same request without an answer creates no card either');

    harness.editRow(TASK_ID, { status: 'New', start: '' });
    await harness.poll();
    assert.deepEqual(cardIds(), [CARD_ID]);
    assert.equal(runCount(), 1);
  });

  it('continues the one card that stores the task id, and asks when several or another task hold it', async () => {
    harness = createHarness({
      row: {
        start: START_DATE,
        progress: '60%',
        notes: 'The current text.',
      },
    });
    let tracker = {
      taskId: TASK_ID,
      sourceId: harness.source.id,
    };
    harness.readyCard('card-a', { columnId: 'done', metadata: { tracker } });
    harness.readyCard('card-same-title', { title: 'Write the page', columnId: 'done' });
    harness.readyCard('card-other-source', { columnId: 'done', metadata: { tracker: { ...tracker, sourceId: 'other' } } });
    let taken = await harness.poll();
    assert.deepEqual(taken.claimed.map(item => item.sessionId), ['card-a']);
    assert.equal(harness.row(TASK_ID).start, START_DATE);
    assert.equal(harness.row(TASK_ID).progress, '60%');
    assert.equal(cardIds().length, 3);
    await repeatPolls();
    assert.equal(runCount('card-a'), 1);
    assert.match(lastPrompt(), /The current text\./);
    await harness.close();
    harness.remove();

    harness = createHarness({
      row: {
        start: START_DATE,
      },
    });
    tracker.sourceId = harness.source.id;
    harness.readyCard('card-a', { columnId: 'done', metadata: { tracker } });
    harness.readyCard('card-b', { columnId: 'done', metadata: { tracker } });
    await harness.poll();
    assert.match(harness.row(TASK_ID).notification, /Several cards belong to this task: card-a, card-b/);
    assert.equal(harness.pool.calls.length, 0);
    harness.editRow(TASK_ID, { status: 'New', session: 'card-b' });
    await harness.poll();
    assert.equal(harness.row(TASK_ID).session, 'card-b');
    assert.equal(runCount('card-b'), 1);
    assert.equal(cardIds().length, 2);
    await harness.close();
    harness.remove();

    harness = createHarness();
    harness.readyCard(CARD_ID, { columnId: 'done', metadata: { tracker: { ...tracker, sourceId: 'other' } } });
    await harness.poll();
    assert.match(harness.row(TASK_ID).notification, /Card tracker-t-1 belongs to task "T-1" of other/);
    assert.equal(harness.pool.calls.length, 0);
  });

  it('starts one run for each of two status-only answers, and none for a repeated one', async () => {
    harness = createHarness();
    await harness.poll();
    for (let answer of [1, 2]) {
      await askOwner(`Question ${answer}?`);
      let beforeAnswer = fs.readFileSync(journalFile(), 'utf8');
      harness.editRow(TASK_ID, { status: 'New' });
      let answered = await harness.poll();
      assert.deepEqual(answered.events.map(item => item.kind), ['owner_response']);
      await boardTick();
      assert.equal(runCount(), answer + 1, `answer ${answer} starts one run`);
      // The process ended before the journal recorded the answer, so the next poll sees it again.
      fs.writeFileSync(journalFile(), beforeAnswer);
      harness.editRow(TASK_ID, { status: 'New' });
      await restart();
      await repeatPolls();
      assert.equal(runCount(), answer + 1, `answer ${answer} counts once`);
    }
    assert.deepEqual(cardIds(), [CARD_ID]);
  });

  it('starts nothing for an approval on a Paused row, then one run that sees it once the row is New', async () => {
    harness = createHarness();
    await harness.poll();
    await askOwner('Approve?');
    harness.editRow(TASK_ID, { status: 'Paused', notes: 'Approved, option B.' });
    await harness.settle();
    await repeatPolls();
    assert.equal(runCount(), 1);
    await restart();
    await repeatPolls();
    assert.equal(runCount(), 1);

    harness.editRow(TASK_ID, { status: 'New' });
    await repeatPolls();
    assert.equal(runCount(), 2);
    assert.match(lastPrompt(), /Approved, option B\./);
  });

  it('answers the open question once when a paused task returns to New without new text', async () => {
    harness = createHarness();
    await harness.poll();
    await askOwner('Continue?');
    harness.editRow(TASK_ID, { status: 'Paused' });
    await repeatPolls();
    assert.equal(runCount(), 1);
    let paused = fs.readFileSync(journalFile(), 'utf8');

    harness.editRow(TASK_ID, { status: 'New' });
    let resumed = await harness.poll();
    assert.deepEqual(resumed.events.map(item => item.kind), ['resume']);
    await boardTick();
    await harness.poll();
    assert.equal(runCount(), 2);
    assert.equal(harness.row(TASK_ID).status, 'In progress');
    // The process ended after the reply and before the journal recorded the resume.
    fs.writeFileSync(journalFile(), paused);
    harness.editRow(TASK_ID, { status: 'New' });
    await restart();
    await repeatPolls();
    assert.equal(runCount(), 2);

    await askOwner('And now?');
    for (let status of ['Paused', 'New']) {
      harness.editRow(TASK_ID, { status });
      await repeatPolls();
    }
    assert.equal(runCount(), 3, 'a second pause and New answers the next question');
  });

  it('answers a question in the decision lane once when text was added during the pause', async () => {
    harness = createHarness();
    await harness.poll();
    await askOwner('Which option?');
    harness.moveCard(CARD_ID, 'needs-decision');
    await harness.poll();
    harness.editRow(TASK_ID, { status: 'Paused', notes: 'Option C.' });
    await harness.settle();
    harness.editRow(TASK_ID, { status: 'New' });
    await harness.poll();
    let replies = harness.service.getCard(CARD_ID).metadata.returns.filter(item => item.payload?.commentId);
    assert.equal(replies.length, 1, 'the text is the answer; New adds no second one');
    await repeatPolls();
    assert.equal(runCount(), 2);
    assert.match(lastPrompt(), /Option C\./);
  });

  it('waits for text that arrives together with New and starts one run that sees it', async () => {
    harness = createHarness();
    await harness.poll();
    await askOwner('Which option?');
    harness.editRow(TASK_ID, { status: 'Paused' });
    await harness.poll();
    harness.editRow(TASK_ID, { status: 'New', notes: 'Option D.' });
    await repeatPolls();
    assert.equal(runCount(), 1, 'the edit is still settling');
    await harness.poll(1_500);
    await repeatPolls();
    assert.equal(runCount(), 2);
    assert.match(lastPrompt(), /Option D\./);
  });

  it('only resumes on another status, and on New while a run is live', async () => {
    harness = createHarness();
    await harness.poll();
    for (let status of ['Paused', 'New']) {
      harness.editRow(TASK_ID, { status });
      await repeatPolls();
    }
    assert.equal(runCount(), 1);
    assert.equal(harness.service.getCard(CARD_ID).metadata.humanAnswer, undefined);

    await askOwner('Continue?');
    for (let status of ['Paused', 'Waiting for user']) {
      harness.editRow(TASK_ID, { status });
      await repeatPolls();
    }
    assert.equal(runCount(), 1);
    assert.equal(harness.service.getCard(CARD_ID).metadata.humanAnswer, undefined);
    assert.equal(harness.row(TASK_ID).status, 'Waiting for user');
  });

  it('gives a task that was edited while reassigned its current text and accepts its result', async () => {
    harness = createHarness();
    await harness.poll();
    let startDate = harness.row(TASK_ID).start;
    harness.editRow(TASK_ID, { assignee: 'w2' });
    await harness.poll();
    harness.editRow(TASK_ID, { assignee: 'w1', status: 'New', description: 'Three pages.' });
    await harness.poll();
    let card = harness.service.getCard(CARD_ID);
    assert.match(card.body, /Three pages\./);
    assert.equal(card.metadata.tracker.revision, 2);
    assert.equal(runCount(), 1, 'the running stage goes on');
    assert.equal(harness.row(TASK_ID).start, startDate);
    await finishTask();
    assert.equal(harness.alerts.some(alert => alert.reason === 'stale_result'), false);
  });

  it('continues a waiting task that comes back as New with one run', async () => {
    harness = createHarness();
    await harness.poll();
    await askOwner('Which template?');
    harness.editRow(TASK_ID, { assignee: 'w2' });
    await harness.poll();
    harness.editRow(TASK_ID, { assignee: 'w1', status: 'New', notes: 'Template B.' });
    await repeatPolls();
    assert.equal(runCount(), 2);
    assert.match(lastPrompt(), /Template B\./);
  });

  it('takes over an expired claim on the same card without a second run', async () => {
    harness = createHarness({
      queueOptions: {
        claimedPatch: {},
      },
    });
    await harness.poll();
    let startDate = harness.row(TASK_ID).start;
    let takeOver = service => createTrackerQueue({
      source: harness.source,
      dispatcher: createBoardDispatcher({
        service,
        sourceId: harness.source.id,
      }),
      readBudget: trackerBudget,
      workerId: 'w1',
      installationId: 'inst-2',
      stateDir: path.join(harness.dir, 'queue-2'),
      fields: {
        startedAt: 'start',
        progress: 'progress',
      },
      eligibleStatuses: ['New'],
      now: () => 10 * 60 * 60_000,
    }).poll();
    let taken = await takeOver(harness.service);
    assert.deepEqual(taken.claimed.map(item => item.sessionId), [CARD_ID]);
    await repeatPolls();
    assert.equal(harness.pool.calls.length, 1);
    assert.equal(harness.row(TASK_ID).start, startDate);
    assert.deepEqual(cardIds(), [CARD_ID]);
  });
});
