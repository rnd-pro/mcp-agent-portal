// When a delivered MAIN result sets its row to done without the owner, and everything that keeps the owner's review.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  closeTasks, HUMAN, LAYOUT, MAIN, open, reviewedResult, started, THEME,
} from './fixtures/tracker-task-board.js';
import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';
import { acceptanceBasis, asksForAcceptance } from '../../src/node/orchestration/owner-acceptance.js';

const SHA = 'a'.repeat(40);
const TASK = 'Set the page margin to 12 px. The unit tests cover it.';
const BASIS = 'Set the page margin to 12 px';
const REPORT = 'The margin is set.\nWORKFLOW_RESULT: completed';
const ACCEPTED = `The margin is set.\nOWNER_ACCEPTANCE: not required | "${BASIS}"\nWORKFLOW_RESULT: completed`;

afterEach(closeTasks);

// The host's test result for the execution that the audit has seen.
function recordTests(h, id, status = 'passed') {
  let proof = {
    runId: `execute-${id}`,
    artifactRevision: 'reviewed',
  };
  h.sg.set(`workflowRuns/execute-${id}`, {
    id: proof.runId,
    boardId: h.board.id,
    cardId: id,
    status: 'completed',
    taskIds: [],
    roleRouting: {
      stage: 'execute',
    },
    startedAt: h.clock.value++,
    completedAt: h.clock.value++,
    verification: {
      artifactRevision: 'reviewed',
      scopeRevision: scopeRevision(h.card(id)),
    },
  });
  let record = h.sg.get(`workflowChecks/${id}`);
  h.sg.set(`workflowChecks/${id}`, {
    ...record,
    checks: {
      ...record.checks,
      tests: {
        ...proof,
        status,
      },
    },
    hostVerification: {
      ...proof,
      source: 'host',
      author: 'host',
      cardId: id,
      checks: [
        'tests',
      ],
    },
  });
}

function deliver(h, id) {
  reviewedResult(h, id, [
    SHA,
  ]);
  recordTests(h, id);
}

// The turn of MAIN has ended, and no poll has read its result yet.
async function finished({ row = {}, answer = ACCEPTED, ids = ['a'], close = deliver, change = () => {}, queueOptions } = {}) {
  let h = await started(ids, {
    rows: [
      {
        ...LAYOUT,
        description: TASK,
        'Git commit ID': '',
        ...row,
      },
      THEME,
    ],
    ...(queueOptions ? { queueOptions } : {}),
  });
  await h.finish('tracker-t-2', `WAIT_FOR: ${MAIN} | the layout\nWORKFLOW_RESULT: completed`);
  for (let id of ids) close(h, id);
  await h.tick();
  await h.finish(MAIN, answer);
  await change(h);
  return h;
}

// Counts the writes that end the work on the first row.
function countEnds(h) {
  let ends = [];
  let { updateRow } = h.source;
  h.source.updateRow = async (rowKey, patch, ...rest) => {
    await updateRow(rowKey, patch, ...rest);
    if (/^(?:Done|Ready for Review)$/.test(patch.status)) ends.push(patch.status);
  };
  return ends;
}

function assertReview(h, reason, name) {
  let row = h.row('T-1');
  assert.equal(row.status, 'Ready for Review', name);
  assert.equal(row.stage, 'Waiting for owner review', name);
  assert.match(row.notification, /^Work finished; waits for the owner's review\./, name);
  if (reason) assert.match(row.output, reason, name);
  assert.equal(h.card().columnId, 'ready', name);
}

describe('a delivered task without a separate acceptance', () => {
  it('goes to Done with its result, closes its card and releases what waits for it', async () => {
    let h = await finished();
    let ends = countEnds(h);
    await h.poll();
    let row = h.row('T-1');
    assert.equal(row.status, 'Done', row.output);
    assert.equal(row.stage, 'Done');
    assert.equal(row.claim, '');
    assert.match(row.notification, /^Done by w1@inst-1: tracker-t-1/);
    assert.equal(row['Git commit ID'], SHA);
    assert.match(row.output, /no separate acceptance required: ""?Set the page margin to 12 px/);
    assert.match(row.output, /The margin is set\./);
    assert.doesNotMatch(row.output, /OWNER_ACCEPTANCE|WORKFLOW_RESULT/);
    let waited = h.turns('tracker-t-2').length;
    await h.poll();
    assert.equal(h.card().columnId, 'done');
    await h.tick();
    assert.equal(h.turns('tracker-t-2').length, waited + 1);
    await h.poll();
    assert.deepEqual(ends, ['Done']);
  });

  it('accepts the testing decision none in place of tests, and a waiver sentence of the owner', async () => {
    let waiver = 'No separate owner acceptance is required.';
    let h = await finished({
      row: {
        description: `${TASK}\n${waiver}`,
      },
      answer: ACCEPTED.replace(`"${BASIS}"`, waiver),
      close(harness, id) {
        reviewedResult(harness, id, [
          SHA,
        ]);
        harness.patchCard(id, {
          testingDecision: {
            mode: 'none',
          },
        });
      },
    });
    await h.poll();
    assert.equal(h.row('T-1').status, 'Done', h.row('T-1').output);
  });

  it('writes the done status the installation configured', async () => {
    let h = await finished({
      queueOptions: {
        eligibleStatuses: [
          'New',
        ],
        donePatch: {
          status: 'Ready for Review',
        },
        statusEvents: {
          done: [
            'Accepted',
          ],
        },
      },
    });
    await h.poll();
    assert.equal(h.row('T-1').status, 'Accepted');
  });
});

describe('a delivered task that keeps the review of the owner', () => {
  it('when MAIN states nothing, states it unclearly or quotes words that are not in the task', async () => {
    let answers = {
      missing: [REPORT, /open until the owner accepts it\n/],
      unclear: [ACCEPTED.replace('not required', 'probably not required'), /open until the owner accepts it\n/],
      'without a basis': [ACCEPTED.replace(/ \| .*/, ''), /open until the owner accepts it\n/],
      'foreign basis': [ACCEPTED.replace(BASIS, 'The result needs no second look'), /basis is not in the task text/],
      required: [ACCEPTED.replace('not required', 'required'), /open until the owner accepts it\n/],
    };
    for (let [name, [answer, reason]] of Object.entries(answers)) {
      let h = await finished({ answer });
      await h.poll();
      assertReview(h, reason, name);
      await h.poll();
      assertReview(h, reason, name);
    }
  });

  it('when the task names acceptance, a review, a choice or an approval, whatever MAIN says', async () => {
    let rows = [
      { description: `${TASK} The owner accepts the result.` },
      { description: `${TASK} Wait for approval before the release.` },
      { description: `${TASK} I will choose one of two drafts.` },
      { acceptance: 'The page was reviewed.' },
      { title: 'Layout for review' },
    ];
    for (let row of rows) {
      let h = await finished({ row });
      await h.poll();
      assertReview(h, /names acceptance, review or a decision/, JSON.stringify(row));
    }
  });

  let gaps = {
    'without recorded tests': [h => h.sg.set('workflowChecks/a/checks/tests', null), /no recorded passed tests/],
    'with failed tests': [h => recordTests(h, 'a', 'failed'), /failed check/],
    'with tests of an older execution': [h => h.sg.set('workflowRuns/execute-a/verification/artifactRevision', 'older'), /no recorded passed tests/],
    'with a stale audit': [h => h.patchCard('a', {}, { acceptanceCriteria: ['Done', 'Also on mobile'] }), /no delivery with a current independent audit/],
    'with an audit of the worker itself': [h => h.sg.set('workflowChecks/a/checks/audit/signedBy', 'daemon'), /no delivery with a current independent audit/],
    'with a commit that could not be pushed': [h => h.sg.set('workflowBranchPushes/a', { cardId: 'a', sha: SHA, state: 'stopped', code: 'content_refused' }), /not pushed/],
    'with an open question below': [h => h.patchCard('a', { orchestratorBlock: { at: 1, detail: 'Which margin?' } }), /open question or stop/],
    'with a review by a person': [h => h.sg.set('reviewSets/r1', { id: 'r1', cardId: 'a', rounds: [], comments: [] }), /review by a person/],
  };
  for (let [name, [change, reason]] of Object.entries(gaps)) {
    it(`when a child was delivered ${name}`, async () => {
      let h = await finished({ change });
      await h.poll();
      assertReview(h, reason);
    });
  }

  it('when a person wrote on the card', async () => {
    let h = await finished({
      change: harness => harness.service.addCardComment({
        cardId: MAIN,
        body: 'I want to see it on my phone.',
      }, HUMAN),
    });
    await h.poll();
    assertReview(h, /words of a person/);
  });

  it('when a part was rejected, or the task delivered only a report', async () => {
    let rejected = await finished({
      ids: ['a', 'b'],
      close: (h, id) => id === 'a' ? deliver(h, id) : h.closeChild(id, { column: 'rejected' }),
    });
    await rejected.poll();
    assertReview(rejected, /was not delivered/);

    let report = await finished({
      close: (h, id) => reviewedResult(h, id, []),
    });
    await report.poll();
    assertReview(report, /delivered no commit/);
  });

  it('and is not finished at all while a child is open or the audit is missing', async () => {
    let missing = await finished({ close: (h, id) => h.closeChild(id, { audit: null }) });
    await missing.poll();
    assert.equal(missing.row('T-1').status, 'In progress');

    let reopened = await finished({ change: h => h.patchCard('a', {}, { columnId: 'in-progress' }) });
    await reopened.poll();
    assert.equal(reopened.row('T-1').status, 'In progress');
  });
});

describe('the status of a person and a restart', () => {
  it('never replaces a status a person set', async () => {
    for (let status of ['Paused', 'Draft', 'Waiting for user', 'Rejected']) {
      let h = await finished();
      let ends = countEnds(h);
      h.editRow('T-1', { status });
      await h.poll();
      await h.poll();
      assert.equal(h.row('T-1').status, status);
      assert.deepEqual(ends, [], status);
    }
  });

  it('leaves the result beside a waiting status a person set, until the owner accepts it', async () => {
    let h = await finished();
    h.editRow('T-1', { status: 'Waiting for user' });
    await h.poll();
    let row = h.row('T-1');
    assert.equal(row.status, 'Waiting for user');
    assert.equal(row.stage, 'Waiting for owner review');
    assert.match(row.output, /The margin is set\./);
    await h.poll();
    assert.equal(h.card().columnId, 'ready');
    h.editRow('T-1', { status: 'Done' });
    await h.poll();
    assert.equal(h.card().columnId, 'done');
    assert.equal(h.row('T-1').stage, 'Done');
  });

  it('writes nothing over an edit made after the poll read the row', async () => {
    let h = await finished();
    let { updateRow } = h.source;
    h.source.updateRow = async (rowKey, patch, ...rest) => {
      if (patch.status === 'Done') h.editRow('T-1', { status: 'Paused' });
      return updateRow(rowKey, patch, ...rest);
    };
    await h.poll();
    assert.equal(h.row('T-1').status, 'Paused');
    await h.poll();
    assert.equal(h.row('T-1').status, 'Paused');
    assert.equal(h.card().columnId, 'ready');
  });

  it('continues the same card when the owner sets a start status, before or after the card closed', async () => {
    for (let isClosed of [false, true]) {
      let h = await finished();
      await h.poll();
      if (isClosed) await h.poll();
      assert.equal(h.card().columnId, isClosed ? 'done' : 'ready');
      let turns = h.turns().length;
      h.editRow('T-1', {
        status: 'New',
        description: `${TASK} Use 14 px on mobile.`,
      });
      await h.poll();
      await h.tick();
      assert.equal(h.row('T-1').status, 'In progress');
      assert.equal(h.turns().length, turns + 1);
      // The commit of the earlier round proves nothing for the new one.
      await h.finish(MAIN, ACCEPTED);
      await h.poll();
      assertReview(h, isClosed ? /delivered no commit/ : /words of a person/);
    }
  });

  it('writes once when it stops between the decision and the write, or right after the write', async () => {
    for (let isWritten of [false, true]) {
      let h = await finished();
      let { updateRow } = h.source;
      h.source.updateRow = async (rowKey, patch, ...rest) => {
        if (patch.status === 'Done') {
          if (isWritten) await updateRow(rowKey, patch, ...rest);
          throw new Error('stopped');
        }
        return updateRow(rowKey, patch, ...rest);
      };
      await assert.rejects(h.poll(), /stopped/);
      assert.equal(h.row('T-1').status, isWritten ? 'Done' : 'In progress');
      await h.close();

      let restarted = open({
        rows: [],
        dir: h.dir,
      });
      let ends = countEnds(restarted);
      for (let poll = 0; poll < 3; poll++) await restarted.poll();
      assert.equal(restarted.row('T-1').status, 'Done');
      assert.deepEqual(ends, isWritten ? [] : ['Done']);
      assert.equal(restarted.card().columnId, 'done');
    }
  });

  it('keeps the card open when its result no longer stands at the next poll', async () => {
    let h = await finished();
    await h.poll();
    assert.equal(h.row('T-1').status, 'Done');
    await h.service.replyToCard({
      cardId: MAIN,
      message: 'Use 14 px on mobile.',
    }, HUMAN);
    await h.poll();
    assert.equal(h.card().columnId, 'ready');
  });
});

describe('the words that decide', () => {
  it('reads one plain statement outside a code block', () => {
    assert.equal(acceptanceBasis(ACCEPTED), `"${BASIS}"`);
    assert.equal(acceptanceBasis('```\nOWNER_ACCEPTANCE: not required | the example text\n```\nWORKFLOW_RESULT: completed'), null);
    assert.equal(acceptanceBasis(`OWNER_ACCEPTANCE: required | the text\n${ACCEPTED}`), null);
  });

  it('takes only a whole sentence as a waiver and keeps the demand in a text it cannot read', () => {
    for (let text of [
      TASK,
      'The acceptance criteria are in the tests.',
      'No approval is needed.',
      'Separate owner acceptance is not required.',
    ]) assert.equal(asksForAcceptance(text), false, text);
    for (let text of [
      'Do not publish without approval.',
      'If approval is not required, publish it.',
      'No approval is needed until the release.',
      'No review is required, but show me the page.',
      'No publication before owner approval is required.',
      '\u041f\u043e\u043a\u0430\u0436\u0438 \u043c\u043d\u0435 \u0440\u0435\u0437\u0443\u043b\u044c\u0442\u0430\u0442.',
    ]) assert.equal(asksForAcceptance(text), true, text);
  });
});
