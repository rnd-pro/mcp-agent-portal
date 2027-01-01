// When a delivered MAIN result sets its row to done without the owner, and everything that keeps the owner's review.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  AGENT, closeTasks, HOUR, HUMAN, LAYOUT, MAIN, open, reviewedResult, started, THEME,
} from './fixtures/tracker-task-board.js';
import { WriteUnconfirmedError } from '../../src/node/tracker-queue/task-sources.js';
import { createWriteCheck } from '../../src/node/tracker-queue/row-check.js';
import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';
import { registerAmendment, unregisterAmendment } from '../../src/node/tracker-queue/amendments.js';
import { leavesNothingOpen } from '../../src/node/orchestration/owner-acceptance.js';
import { commandHash } from '../../packages/agent-pool-mcp/src/operations/checkout-commit.js';
import { HISTORY_FILE } from '../../packages/agent-pool-mcp/src/operations/operation-records.js';

const SHA = 'a'.repeat(40);
const WAIVER = 'No separate owner acceptance is required.';
const WORK = 'Set the page margin to 12 px. The unit tests cover it.';
const TASK = `${WORK}\n\n${WAIVER}`;
const REPORT = 'The margin is set.\nWORKFLOW_RESULT: completed';
const OPEN_LINE = 'OPEN_FOR_OWNER: no request, no question, no unfixed failure';
const ACCEPTED = `The margin is set.\n${OPEN_LINE}\nWORKFLOW_RESULT: completed`;
const WEEK = 7 * 86_400_000;

let { AGENT_POOL_LEDGER_DIR: ledgerDir } = process.env;

afterEach(async () => {
  await closeTasks();
  if (ledgerDir === undefined) delete process.env.AGENT_POOL_LEDGER_DIR;
  else process.env.AGENT_POOL_LEDGER_DIR = ledgerDir;
});

// A finished `npm test` operation of this host on a commit.
function recordTestRun(h, commit, exitCode) {
  let dir = path.join(h.dir, 'ledger');
  process.env.AGENT_POOL_LEDGER_DIR = dir;
  fs.mkdirSync(dir, {
    recursive: true,
  });
  fs.writeFileSync(path.join(dir, HISTORY_FILE), JSON.stringify({
    entries: [
      {
        leaseId: 'test-run',
        commandHash: commandHash([
          'npm',
          'test',
        ]),
        commit,
        startCommit: commit,
        exitReason: exitCode ? 'failed' : 'success',
        exitCode,
      },
    ],
  }));
}

function damageHistory(h) {
  recordTestRun(h, SHA, 0);
  fs.writeFileSync(path.join(h.dir, 'ledger', HISTORY_FILE), '{"entries": [');
}

function recordPush(h, id, patch = {}) {
  h.sg.set(`workflowBranchPushes/${id}`, {
    cardId: id,
    sha: SHA,
    state: 'pushed',
    submodules: [],
    attempts: 1,
    nextAt: 0,
    at: h.clock.value,
    ...patch,
  });
}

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
  recordPush(h, id);
}

// The board closes a card only after its turns; the fixture closes it at once.
function endTurns(h, cardId) {
  for (let run of h.turns(cardId).filter(item => item.status === 'running')) {
    h.sg.set(`workflowRuns/${run.id}`, {
      ...run,
      status: 'completed',
      completedAt: h.clock.value++,
    });
  }
  let entries = h.service.listQueueEntries(h.board.id).filter(item => item.cardId === cardId);
  h.sg.commit([`workflowLeases/${cardId}`, ...entries.map(entry => `workflowQueueEntries/${entry.admissionId}`)].map(place => ({
    op: 'delete',
    path: place,
  })), 'test');
}

// The turn of MAIN has ended, and no poll has read its result yet.
async function finished({ row = {}, answer = ACCEPTED, ids = ['a'], close = deliver, change = () => {}, ...options } = {}) {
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
    ...options,
  });
  await h.finish('tracker-t-2', `WAIT_FOR: ${MAIN} | the layout\nWORKFLOW_RESULT: completed`);
  for (let id of ids) {
    endTurns(h, id);
    close(h, id);
  }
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

function assertReview(h, reason, name = 'the row') {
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
    assert.match(row.output, /no separate acceptance required: "No separate owner acceptance is required\."\n/);
    assert.match(row.output, /The margin is set\./);
    assert.doesNotMatch(row.output, /OPEN_FOR_OWNER|WORKFLOW_RESULT/);
    let waited = h.turns('tracker-t-2').length;
    await h.poll();
    assert.equal(h.card().columnId, 'done');
    await h.tick();
    assert.equal(h.turns('tracker-t-2').length, waited + 1);
    await h.poll();
    assert.deepEqual(ends, ['Done']);
  });

  it('accepts the testing decision none or a successful test operation in place of the recorded tests', async () => {
    let proofs = {
      none: h => h.patchCard('a', {
        testingDecision: {
          mode: 'none',
        },
      }),
      operation: h => recordTestRun(h, SHA, 0),
    };
    for (let [name, prove] of Object.entries(proofs)) {
      let h = await finished({
        close(harness, id) {
          reviewedResult(harness, id, [
            SHA,
          ]);
          recordPush(harness, id);
          prove(harness);
        },
      });
      await h.poll();
      assert.equal(h.row('T-1').status, 'Done', `${name}: ${h.row('T-1').output}`);
    }
  });

  it('reads the sentence of the owner from a context field as well', async () => {
    let h = await finished({
      contextFields: [
        'notes',
      ],
      row: {
        description: WORK,
        notes: 'Owner acceptance: not required',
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

function queueTurn(h, cardId) {
  h.sg.set(`workflowQueueEntries/queued-${cardId}`, {
    admissionId: `queued-${cardId}`,
    boardId: h.board.id,
    cardId,
    enqueuedAt: h.clock.value++,
  });
}

// A turn that the board still starts although the result of MAIN stands.
let turns = {
  'a lifted stop queued a turn of MAIN': {
    cardId: MAIN,
    async open(h) {
      let linked = await h.service.linkDependency({
        cardId: MAIN,
        dependsOn: [
          {
            cardId: h.readyCard('fix', { columnId: 'ideas' }).id,
          },
        ],
      }, HUMAN);
      assert.equal(linked.ok, true);
      h.patchCard(MAIN, {
        orchestratorBlock: {
          cause: 'reengagement_cap',
          detail: 'Automatic retries stopped.',
          at: h.clock.value++,
        },
      }, { lifecycle: 'idle' });
      h.closeChild('fix');
      let { released } = h.service.releaseDependencies(h.board.id);
      assert.deepEqual(released.map(item => item.cardId), [MAIN]);
      assert.equal(h.service.pendingResult(h.card())?.nothingOpen, true);
    },
  },
  'a turn of a child card is queued': {
    cardId: 'a',
    open: h => queueTurn(h, 'a'),
  },
  'a turn of MAIN holds its lease': {
    cardId: MAIN,
    open: h => h.sg.set(`workflowLeases/${MAIN}`, {
      cardId: MAIN,
      boardId: h.board.id,
      leaseExpiresAt: h.clock.value + WEEK,
    }),
  },
  'a turn of MAIN is due but not queued yet': {
    cardId: MAIN,
    open: h => h.patchCard(MAIN, {
      returns: [
        {
          eventId: 'news',
          kind: 'discovered',
          detail: 'New fact.',
          actionable: true,
          raisedBy: 'board',
          raisedAt: h.clock.value++,
          correlationId: MAIN,
        },
      ],
    }),
  },
};

const OPEN_TURN = /has a turn that is due, queued or running/;

function endOpenTurn(h, cardId) {
  endTurns(h, cardId);
  h.patchCard(cardId, { returns: [] }, { lifecycle: 'idle' });
}

function assertInProgress(h, cardId, name = 'the row') {
  let row = h.row('T-1');
  assert.equal(row.status, 'In progress', name);
  assert.ok(row.stage.startsWith(`Waiting: "${h.card(cardId).title}" has a turn`), `${name}: ${row.stage}`);
  assert.notEqual(row.claim, '', name);
  assert.equal(h.card().columnId, 'ready', name);
}

let doneAlerts = h => h.alerts.filter(alert => alert.reason === 'task_done' && alert.taskId === 'T-1');

function countWrites(h) {
  let writes = [];
  let { updateRow } = h.source;
  h.source.updateRow = async (rowKey, patch, ...rest) => {
    await updateRow(rowKey, patch, ...rest);
    writes.push(patch);
  };
  return writes;
}

describe('a finished result beside an open turn', () => {
  for (let [name, { cardId, open: openTurn }] of Object.entries(turns)) {
    it(`stays in progress while ${name}, and is done after it`, async () => {
      let h = await finished({ change: openTurn });
      await h.poll();
      assertInProgress(h, cardId, name);
      let writes = countWrites(h);
      await h.poll();
      await h.poll();
      assert.deepEqual(writes, [], 'nothing is written again');
      assert.deepEqual(doneAlerts(h), []);
      endOpenTurn(h, cardId);
      await h.poll();
      assert.equal(h.row('T-1').status, 'Done', h.row('T-1').output);
      assert.equal(h.row('T-1').claim, '');
      await h.poll();
      assert.equal(h.card().columnId, 'done');
      assert.equal(doneAlerts(h).length, 1);
    });

    it(`goes back to in progress when ${name} after Done, and is done once more without a second alert`, async () => {
      let h = await finished();
      await h.poll();
      assert.equal(h.row('T-1').status, 'Done');
      await openTurn(h);
      await h.poll();
      assertInProgress(h, cardId, name);
      assert.doesNotMatch(h.row('T-1').notification, /Done by/);
      await h.poll();
      assertInProgress(h, cardId, name);
      endOpenTurn(h, cardId);
      await h.poll();
      assert.equal(h.row('T-1').status, 'Done', h.row('T-1').output);
      await h.poll();
      assert.equal(h.card().columnId, 'done');
      assert.equal(doneAlerts(h).length, 1);
    });

    it(`waits for review when the turn never ends: ${name}`, async () => {
      for (let isDone of [false, true]) {
        let h = await finished(isDone ? {} : { change: openTurn });
        if (isDone) {
          await h.poll();
          await openTurn(h);
        }
        await h.poll();
        await h.poll(HOUR - 1);
        assertInProgress(h, cardId, name);
        let told = doneAlerts(h).length;
        await h.poll(1);
        assertReview(h, OPEN_TURN, name);
        assert.equal(doneAlerts(h).length, told + 1);
        await h.poll();
        assertReview(h, OPEN_TURN, name);
        assert.equal(doneAlerts(h).length, told + 1);
        h.editRow('T-1', { status: 'Done' });
        await h.poll();
        assert.equal(h.card().columnId, 'done', `${name}: the Done of the owner`);
      }
    });
  }

  let queued = turns['a lifted stop queued a turn of MAIN'].open;

  it('runs the queued turn of a normal release and takes its new result', async () => {
    let h = await finished({ change: queued });
    await h.poll();
    assertInProgress(h, MAIN);
    await h.tick();
    assert.equal(h.runOf(MAIN).status, 'running');
    await h.poll();
    assert.equal(h.row('T-1').status, 'In progress');
    await h.finish(MAIN, ACCEPTED.replace('The margin is set.', 'The margin is checked again.'));
    await h.poll();
    assert.equal(h.row('T-1').status, 'Done', h.row('T-1').output);
    assert.match(h.row('T-1').output, /checked again/);
    await h.poll();
    assert.equal(h.card().columnId, 'done');
  });

  it('ends in review when the turn leaves something open', async () => {
    let h = await finished({ change: queued });
    await h.poll();
    await h.tick();
    await h.finish(MAIN, REPORT);
    await h.poll();
    assertReview(h, /MAIN did not report/);
  });

  it('waits through a pause of the card, and counts the time anew after a pause on the row', async () => {
    let card = await finished({ change: queued });
    await card.service.controlWorkItem({ cardId: MAIN, action: 'pause', reason: 'Paused.' }, HUMAN);
    await card.poll();
    assertInProgress(card, MAIN, 'paused card');
    card.service.resumeWorkItem({ cardId: MAIN, reason: 'Paused.' }, HUMAN);
    await card.poll();
    assertInProgress(card, MAIN, 'lifted pause');
    await card.tick();
    await card.finish(MAIN, ACCEPTED);
    await card.poll();
    assert.equal(card.row('T-1').status, 'Done', card.row('T-1').output);

    let row = await finished({ change: h => queueTurn(h, 'a') });
    await row.poll();
    row.editRow('T-1', { status: 'Paused' });
    await row.poll();
    await row.poll(3 * HOUR);
    assert.equal(row.row('T-1').status, 'Paused');
    row.editRow('T-1', { status: 'In progress' });
    await row.poll();
    await row.poll();
    assertInProgress(row, 'a', 'resumed row');
    endOpenTurn(row, 'a');
    await row.poll();
    assert.equal(row.row('T-1').status, 'Done', row.row('T-1').output);
  });

  it('keeps a start status while the turn is only queued, also on a paused board, and then waits for review', async () => {
    for (let mode of ['autonomous', 'paused']) {
      let h = await finished({ change: item => queueTurn(item, 'a') });
      h.service.updateWorkflowBoard({
        patch: {
          mode,
        },
        actor: 'test',
        reason: 'test',
      });
      await h.poll();
      h.editRow('T-1', { status: 'New' });
      await h.poll();
      await h.poll();
      assert.equal(h.row('T-1').status, 'New', mode);
      assert.match(h.row('T-1').stage, /has a turn/, mode);
      endOpenTurn(h, 'a');
      await h.poll();
      assertReview(h, null, mode);
    }
  });

  it('replaces a start status once the turn runs', async () => {
    let h = await finished({ change: queued });
    await h.poll();
    h.editRow('T-1', { status: 'New' });
    await h.poll();
    assert.equal(h.row('T-1').status, 'New');
    await h.tick();
    assert.equal(h.runOf(MAIN).status, 'running');
    await h.poll();
    assert.equal(h.row('T-1').status, 'In progress');
    await h.finish(MAIN, ACCEPTED);
    await h.poll();
    assert.equal(h.row('T-1').status, 'Done', h.row('T-1').output);
  });

  it('does not count an expired lease', async () => {
    let h = await finished({
      change: item => item.sg.set(`workflowLeases/${MAIN}`, {
        cardId: MAIN,
        boardId: item.board.id,
        leaseExpiresAt: item.clock.value - 1,
      }),
    });
    await h.poll();
    assert.equal(h.row('T-1').status, 'Done', h.row('T-1').output);
  });

  it('goes to review at once when something else is missing or the row does not waive the acceptance', async () => {
    let missing = await finished({
      async change(h) {
        recordPush(h, 'a', { state: 'stopped', code: 'content_refused' });
        queueTurn(h, 'a');
      },
    });
    await missing.poll();
    assertReview(missing, /not pushed/);

    let plain = await finished({
      row: { description: WORK },
      change: h => queueTurn(h, 'a'),
    });
    await plain.poll();
    assertReview(plain);
  });

  it('keeps a status a person sets while the done status is taken back', async () => {
    let h = await finished();
    await h.poll();
    queueTurn(h, 'a');
    let { updateRow } = h.source;
    h.source.updateRow = async (rowKey, patch, ...rest) => {
      if (patch.status === 'In progress') h.editRow('T-1', { status: 'Waiting for user' });
      return updateRow(rowKey, patch, ...rest);
    };
    await h.poll();
    await h.poll();
    assert.equal(h.row('T-1').status, 'Waiting for user');
    assert.equal(h.card().columnId, 'ready');
  });

  it('takes the done status back once also after a stop around the write', async () => {
    for (let isWritten of [false, true]) {
      let h = await finished();
      await h.poll();
      queueTurn(h, 'a');
      let { updateRow } = h.source;
      h.source.updateRow = async (rowKey, patch, ...rest) => {
        if (patch.status !== 'In progress') return updateRow(rowKey, patch, ...rest);
        if (isWritten) await updateRow(rowKey, patch, ...rest);
        throw Object.assign(new Error('stopped'), {
          code: 'generation_fenced',
        });
      };
      await assert.rejects(h.poll(), /stopped/);
      await h.close();
      let restarted = open({
        rows: [],
        dir: h.dir,
      });
      await restarted.poll();
      assertInProgress(restarted, 'a', `written: ${isWritten}`);
      endOpenTurn(restarted, 'a');
      await restarted.poll();
      await restarted.poll();
      assert.equal(restarted.row('T-1').status, 'Done');
      assert.equal(restarted.card().columnId, 'done');
    }
  });
});

// What the owner sets on a row after the write that took the done status back, and where the task is then.
let ownerStatuses = {
  async Cancelled(h, name) {
    assert.equal(h.row('T-1').status, 'Cancelled', name);
    assert.equal(h.card().columnId, 'rejected', name);
    assert.equal(h.row('T-1').claim, '', name);
    let started = h.turns('tracker-t-2').length;
    await h.tick();
    assert.equal(h.turns('tracker-t-2').length, started, `${name}: what depends on the task does not start`);
  },
  async Paused(h, name) {
    assert.equal(h.row('T-1').status, 'Paused', name);
    assert.equal(h.row('T-1').stage, 'Paused by owner', name);
    assert.ok(h.card().blockers.length, `${name}: the card is paused`);
    endTurns(h, 'a');
    await h.poll();
    assert.equal(h.row('T-1').status, 'Paused', name);
    assert.equal(h.card().columnId, 'ready', name);
  },
  async Done(h, name) {
    assert.equal(h.row('T-1').status, 'Done', name);
    assert.equal(h.row('T-1').stage, 'Done', name);
    assert.equal(h.card().columnId, 'done', name);
  },
  async 'Waiting for user'(h, name) {
    assert.equal(h.row('T-1').status, 'Waiting for user', name);
    endTurns(h, 'a');
    await h.poll();
    await h.poll();
    assert.equal(h.row('T-1').status, 'Waiting for user', name);
    assert.match(h.row('T-1').output, /was set by a person/, name);
    assert.equal(h.card().columnId, 'ready', name);
  },
};

// The write that takes the done status back reaches the row, and the queue does not learn of it.
async function interruptTakeBack(h, how, isOwn = patch => patch.claim && patch.status !== undefined) {
  let { updateRow } = h.source;
  h.source.updateRow = async (rowKey, patch, guard, identity) => {
    if (!isOwn(patch)) return updateRow(rowKey, patch, guard, identity);
    h.source.updateRow = updateRow;
    let rows = await h.source.listRows();
    await updateRow(rowKey, patch, guard, identity);
    if (how !== 'an unconfirmed write') throw Object.assign(new Error('stopped'), { code: 'generation_fenced' });
    throw new WriteUnconfirmedError(createWriteCheck({ rowKey, identity, patch, guard, rows }));
  };
  if (how === 'an unconfirmed write') await h.poll();
  else await assert.rejects(h.poll(), /stopped/);
}

describe('a status of the owner right behind the write that takes the done status back', () => {
  for (let [status, check] of Object.entries(ownerStatuses)) {
    for (let how of ['a stop', 'a restart', 'an unconfirmed write']) {
      for (let claimedPatch of [undefined, {}]) {
        let name = `${status} after ${how}${claimedPatch ? ' without an in-progress status' : ''}`;
        it(name, async () => {
          let queueOptions = {
            eligibleStatuses: ['New'],
            donePatch: {
              status: 'Ready for Review',
            },
            ...(claimedPatch ? { claimedPatch } : {}),
          };
          let h = await finished({ queueOptions });
          await h.poll();
          assert.equal(h.row('T-1').status, 'Done');
          queueTurn(h, 'a');
          await interruptTakeBack(h, how);
          assert.equal(h.row('T-1').status, claimedPatch ? 'New' : 'In progress');
          assert.notEqual(h.row('T-1').claim, '', name);
          h.editRow('T-1', { status });
          if (how === 'a restart') {
            await h.close();
            h = open({
              rows: [],
              dir: h.dir,
              queueOptions,
            });
          }
          await h.poll();
          await h.poll();
          await check(h, name);
        });
      }
    }
  }

  for (let [status, column] of [['Done', 'done'], ['Cancelled', 'rejected']]) {
    for (let how of ['a stop', 'an unconfirmed write']) {
      it(`${status} closes the card after ${how} behind the write that sets the row back to review`, async () => {
        let h = await finished();
        await h.poll();
        recordTestRun(h, SHA, 1);
        await interruptTakeBack(h, how, patch => patch.status === 'Ready for Review');
        assert.equal(h.row('T-1').status, 'Ready for Review');
        h.editRow('T-1', { status });
        await h.poll();
        await h.poll();
        assert.equal(h.row('T-1').status, status);
        assert.equal(h.row('T-1').stage, status);
        assert.equal(h.card().columnId, column);
      });
    }
  }

  it('sends the done alert again for the result of a later edit, and only then', async () => {
    let h = await finished();
    await h.poll();
    assert.equal(doneAlerts(h).length, 1);
    await turns['a lifted stop queued a turn of MAIN'].open(h);
    await h.poll();
    assertInProgress(h, MAIN);
    h.editRow('T-1', { description: `${WORK} Use 14 px on mobile.\n\n${WAIVER}` });
    await h.settle();
    await h.tick();
    await h.split(['b']);
    await h.finish(MAIN, 'WAIT_FOR: b | the mobile margin\nWORKFLOW_RESULT: completed');
    await h.tick();
    endTurns(h, 'b');
    deliver(h, 'b');
    await h.tick();
    await h.finish(MAIN, ACCEPTED.replace('The margin is set.', 'The margin is 14 px on mobile.'));
    await h.poll();
    assert.equal(h.row('T-1').status, 'Done', h.row('T-1').output);
    assert.equal(doneAlerts(h).length, 2);
    assert.match(doneAlerts(h)[1].message, /14 px on mobile/);
  });
});

describe('a delivered task that keeps the review of the owner', () => {
  it('when MAIN does not deny every request, question and failure in the exact line', async () => {
    let answers = {
      missing: REPORT,
      weaker: ACCEPTED.replace(', no unfixed failure', ''),
      extended: ACCEPTED.replace('no question', 'one question'),
      twice: ACCEPTED.replace(OPEN_LINE, `OPEN_FOR_OWNER: the colour\n${OPEN_LINE}`),
    };
    for (let [name, answer] of Object.entries(answers)) {
      let h = await finished({ answer });
      await h.poll();
      assertReview(h, /MAIN did not report that nothing is left for the owner/, name);
      await h.poll();
      assertReview(h, null, name);
    }
  });

  it('when the row has no such sentence of the owner, limits it or contradicts it, whatever MAIN says', async () => {
    let rows = [
      [{ description: WORK }, /open until the owner accepts it\n/],
      [{ description: `${WORK} No separate owner acceptance is required if the tests pass.` }, /accepts it \(the sentence .* is limited or part of another one: "No separate/],
      [{ description: `${TASK} Except for the header.` }, /accepts it \(the sentence .* is limited by the next one: "Except/],
      [{ acceptance: 'The owner accepts the page.' }, /accepts it \(another sentence of the row contradicts .*: "The owner accepts the page\."\)/],
      [{ title: 'Layout for the review of the owner' }, /accepts it \(another sentence of the row contradicts/],
    ];
    for (let [row, reason] of rows) {
      let h = await finished({ row });
      await h.poll();
      assertReview(h, reason, JSON.stringify(row));
    }
  });

  it('when only the card holds the sentence, which an agent can write there', async () => {
    for (let isEarly of [true, false]) {
      let edit = harness => {
        let result = harness.service.updateWorkItem({
          cardId: MAIN,
          patch: {
            body: TASK,
          },
        }, AGENT);
        assert.notEqual(result.ok, false);
        assert.match(harness.card().body, /No separate owner acceptance is required\./);
      };
      let h = await finished({
        row: {
          description: WORK,
        },
        close(harness, id) {
          if (isEarly) edit(harness);
          deliver(harness, id);
        },
        ...(isEarly ? {} : { change: edit }),
      });
      await h.poll();
      assertReview(h);
      assert.equal(h.row('T-1').description, WORK);
    }
  });

  it('because an agent cannot write the sentence into the row by a scope amendment', async () => {
    let h = await finished({
      row: {
        description: WORK,
      },
    });
    registerAmendment(h.source.id, args => h.queue.amendInput(args));
    try {
      let amendment = {
        cardId: MAIN,
        action: 'amend_scope',
        params: {
          body: TASK,
        },
      };
      let byAgent = await h.service.ownerControls.preview(amendment, AGENT);
      assert.equal(byAgent.reason, 'not_permitted');
      let byOwner = await h.service.ownerControls.preview(amendment, HUMAN);
      assert.equal(byOwner.available, true);
    } finally {
      unregisterAmendment(h.source.id);
    }
  });

  it('when the owner takes the sentence off the row between the read and the write', async () => {
    let h = await finished();
    let { updateRow } = h.source;
    h.source.updateRow = async (rowKey, patch, ...rest) => {
      if (patch.status === 'Done') h.editRow('T-1', { description: WORK });
      return updateRow(rowKey, patch, ...rest);
    };
    await h.poll();
    assert.equal(h.row('T-1').status, 'In progress');
    await h.poll();
    assert.notEqual(h.row('T-1').status, 'Done');
  });

  let gaps = {
    'without recorded tests': [h => h.sg.set('workflowChecks/a/checks/tests', null), /no recorded passed tests/],
    'with failed tests': [h => recordTests(h, 'a', 'failed'), /failed check/],
    'with tests of an older execution': [h => h.sg.set('workflowRuns/execute-a/verification/artifactRevision', 'older'), /no recorded passed tests/],
    'with a stale audit': [h => h.patchCard('a', {}, { acceptanceCriteria: ['Done', 'Also on mobile'] }), /no delivery with a current independent audit/],
    'with an audit of the worker itself': [h => h.sg.set('workflowChecks/a/checks/audit/signedBy', 'daemon'), /no delivery with a current independent audit/],
    'with a commit that could not be pushed': [h => recordPush(h, 'a', { state: 'stopped', code: 'content_refused' }), /not pushed/],
    'without a push record': [h => h.sg.set('workflowBranchPushes/a', null), /without a recorded push/],
    'with the push of an earlier commit only': [h => recordPush(h, 'a', { sha: 'b'.repeat(40) }), /without a recorded push/],
    'with an escalation': [h => h.patchCard('a', { escalation: { kind: 'needs_human', lastAt: 1 } }), /open question or stop/],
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

  it('when a person wrote on any card of the task, also when an agent empties the comments of the card', async () => {
    for (let cardId of [MAIN, 'a']) {
      let h = await finished({
        change(harness) {
          let written = harness.service.addCardComment({
            cardId,
            body: 'I want to see it on my phone.',
          }, HUMAN);
          assert.equal(written.ok, true);
          harness.patchCard(cardId, {
            comments: [],
            humanAnswer: null,
          });
        },
      });
      await h.poll();
      assertReview(h, /a person wrote on a card of the task/, cardId);
    }
  });

  it('when npm test failed on the delivered commit, also with the testing decision none or a recorded pass', async () => {
    for (let mode of ['none', 'tests']) {
      let h = await finished({
        change(harness) {
          if (mode === 'none') harness.patchCard('a', {
            testingDecision: {
              mode,
            },
          });
          recordTestRun(harness, SHA, 1);
        },
      });
      await h.poll();
      assertReview(h, /failed test run/, mode);
    }
  });

  it('when the operation history cannot be read, and the poll goes on with the other rows', async () => {
    let h = await finished({
      change(harness) {
        damageHistory(harness);
        fs.writeFileSync(harness.file, JSON.stringify({
          rows: [
            ...harness.readRows(),
            {
              ...THEME,
              id: 'T-3',
              'Task #': '3',
              assignee: 'w1',
            },
          ],
        }));
      },
    });
    await h.poll();
    assertReview(h, /the operation history is damaged/);
    assert.equal(h.row('T-3').status, 'In progress');
  });

  it('keeps the record of a push while the task is open, so a stopped one still counts after a week', async () => {
    for (let isPushed of [true, false]) {
      let h = await finished({
        async change(harness) {
          if (!isPushed) recordPush(harness, 'a', { state: 'stopped', code: 'content_refused' });
          harness.clock.value += WEEK + 1_000;
          await harness.service.reconcileTick.tickOnce();
        },
      });
      assert.equal(h.sg.get('workflowBranchPushes/a')?.state, isPushed ? 'pushed' : 'stopped');
      await h.poll();
      if (!isPushed) {
        assertReview(h, /not pushed/);
        continue;
      }
      assert.equal(h.row('T-1').status, 'Done', h.row('T-1').output);
      await h.poll();
      await h.service.reconcileTick.tickOnce();
      assert.equal(h.sg.get('workflowBranchPushes/a') ?? null, null, 'the record goes with the end of the task');
    }
  });

  it('when no status of the installation accepts a result', async () => {
    for (let done of [[], [' ']]) {
      let h = await finished({
        queueOptions: {
          eligibleStatuses: [
            'New',
          ],
          donePatch: {
            status: 'Ready for Review',
          },
          statusEvents: {
            done,
          },
        },
      });
      await h.poll();
      assertReview(h, /this queue has no done status/);
    }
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

  it('waits for review when the work ends before a poll replaced a start status', async () => {
    let h = await finished();
    h.editRow('T-1', { status: 'New' });
    await h.poll();
    assertReview(h);
    await h.poll();
    assertReview(h);
  });

  it('leaves the result beside a waiting status a person set, until the owner accepts it', async () => {
    let h = await finished();
    h.editRow('T-1', { status: 'Waiting for user' });
    await h.poll();
    let row = h.row('T-1');
    assert.equal(row.status, 'Waiting for user');
    assert.equal(row.stage, 'Waiting for owner review');
    assert.match(row.output, /The margin is set\./);
    assert.match(row.output, /open until the owner accepts it \(the status "Waiting for user" was set by a person\)/);
    assert.doesNotMatch(row.output, /no separate acceptance required/);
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
        description: `${WORK} Use 14 px on mobile.\n\n${WAIVER}`,
      });
      await h.poll();
      await h.tick();
      assert.equal(h.row('T-1').status, 'In progress');
      assert.equal(h.turns().length, turns + 1);
      // The commit of the earlier round proves nothing for the new one.
      await h.finish(MAIN, ACCEPTED);
      await h.poll();
      if (isClosed) assertReview(h, /delivered no commit/);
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

  it('keeps a status a person set when the work fails, and writes the failure beside it', async () => {
    let h = await finished({
      queueOptions: {
        eligibleStatuses: [
          'New',
        ],
        donePatch: {
          status: 'Ready for Review',
        },
        failedPatch: {
          status: 'Failed',
        },
      },
      change: harness => harness.patchCard(MAIN, {}, { columnId: 'rejected' }),
    });
    h.editRow('T-1', { status: 'Waiting for user' });
    await h.poll();
    let row = h.row('T-1');
    assert.equal(row.status, 'Waiting for user');
    assert.match(row.stage, /^Failed: /);
    assert.match(row.notification, /failed/i);
    assert.equal(row.claim, '');
  });

  it('writes the failed status when the start fails in the poll that claimed the row, without configured start statuses', async () => {
    let h = open({
      rows: [
        {
          ...LAYOUT,
          status: 'Ready',
        },
      ],
      queueOptions: {
        donePatch: {
          status: 'Ready for Review',
        },
        failedPatch: {
          status: 'Failed',
        },
      },
    });
    h.dispatcher.start = async () => {
      throw new Error('board refused');
    };
    await h.poll();
    let row = h.row('T-1');
    assert.equal(row.status, 'Failed');
    assert.match(row.stage, /^Failed: dispatch_failed: board refused/);
    assert.equal(row.claim, '');
  });

  it('does not take its own end status for a later request of the owner', async () => {
    let h = await finished({
      answer: REPORT,
      queueOptions: {
        donePatch: {
          status: 'Ready for Review',
        },
      },
    });
    await h.poll();
    assertReview(h);
    let journal = path.join(h.dir, 'queue');
    let [file] = fs.readdirSync(journal).filter(name => /^[0-9a-f]+\.json$/.test(name));
    let entry = JSON.parse(fs.readFileSync(path.join(journal, file), 'utf8')).tasks['T-1'];
    assert.equal(entry.state, 'done');
    assert.equal(entry.statusLeft, undefined);
  });

  it('replaces a custom status where the end status is already a done status, so the row ends', async () => {
    let h = await finished({
      queueOptions: {
        eligibleStatuses: [
          'New',
        ],
        donePatch: {
          status: 'Done',
        },
      },
    });
    h.editRow('T-1', { status: 'Working on it' });
    await h.poll();
    assert.equal(h.row('T-1').status, 'Done');
    assert.doesNotMatch(h.row('T-1').output, /no separate acceptance required/);
  });
});

// What can happen between the done status the queue wrote and the poll that closes the card.
let changes = {
  'a comment of a person': [h => h.service.addCardComment({ cardId: 'a', body: 'The footer moved.' }, HUMAN), /a person wrote/],
  'a reply of a person': [h => h.service.replyToCard({ cardId: MAIN, message: 'Use 14 px on mobile.' }, HUMAN), /a person wrote/],
  'a failed npm test': [h => recordTestRun(h, SHA, 1), /failed test run/],
  'damage to the operation history': [damageHistory, /operation history is damaged/],
  'a new text on the row': [h => h.editRow('T-1', { description: WORK }), /the row has new input/],
};

describe('a done status of the queue whose result no longer stands', () => {
  function assertSetBack(h, reason, name = 'the row') {
    let row = h.row('T-1');
    assert.equal(row.status, 'Ready for Review', name);
    assert.equal(row.stage, 'Waiting for owner review', name);
    assert.match(row.notification, /^Work finished; waits for the owner's review\.\nSet back to review: /, name);
    assert.match(row.notification, reason, name);
    assert.match(row.output, /The margin is set\./, name);
    assert.notEqual(h.card().columnId, 'done', name);
  }

  async function assertOwnerCloses(h, name = 'the row') {
    h.editRow('T-1', { status: 'Done' });
    await h.poll();
    assert.equal(h.card().columnId, 'done', name);
    await h.poll();
    assert.equal(h.row('T-1').status, 'Done', name);
    assert.equal(h.row('T-1').stage, 'Done', name);
  }

  for (let [name, [change, reason]] of Object.entries(changes)) {
    it(`goes back to review after ${name}, and the Done of the owner closes the card`, async () => {
      let h = await finished();
      await h.poll();
      assert.equal(h.row('T-1').status, 'Done');
      await change(h);
      await h.poll();
      assertSetBack(h, reason, name);
      await h.poll();
      assertSetBack(h, reason, 'the next poll');
      let told = h.alerts.filter(alert => /waits for the owner's review after all/.test(alert.message));
      assert.deepEqual(told.map(alert => [alert.reason, alert.taskId]), [['task_done', 'T-1']]);
      assert.match(told[0].message, reason);
      await assertOwnerCloses(h, name);
    });
  }

  it('leaves a status a person set meanwhile, and a later Done of the owner closes the card', async () => {
    let h = await finished();
    await h.poll();
    await changes['a comment of a person'][0](h);
    h.editRow('T-1', { status: 'Paused' });
    await h.poll();
    await h.poll();
    assert.equal(h.row('T-1').status, 'Paused');
    assert.notEqual(h.card().columnId, 'done');
    h.editRow('T-1', { status: 'Done' });
    await h.poll();
    assert.equal(h.card().columnId, 'done');
  });

  it('never closes the card while the write that sets the row back is refused', async () => {
    let h = await finished();
    await h.poll();
    await changes['a comment of a person'][0](h);
    let { updateRow } = h.source;
    h.source.updateRow = async () => {
      throw Object.assign(new Error('the row changed'), {
        code: 'row_changed',
      });
    };
    await h.poll();
    assert.notEqual(h.card().columnId, 'done');
    h.source.updateRow = updateRow;
    await h.poll();
    assertSetBack(h, /a person wrote/);
    await assertOwnerCloses(h);
  });

  it('goes back also after a restart at any point', async () => {
    let stops = ['before the record of Done', 'after Done', 'before the write back', 'after the write back'];
    for (let stop of stops) {
      let h = await finished();
      let { updateRow } = h.source;
      let stopAt = (status, isWritten) => {
        h.source.updateRow = async (rowKey, patch, ...rest) => {
          if (patch.status !== status) return updateRow(rowKey, patch, ...rest);
          if (isWritten) await updateRow(rowKey, patch, ...rest);
          throw Object.assign(new Error('stopped'), {
            code: 'generation_fenced',
          });
        };
      };
      if (stop === stops[0]) {
        stopAt('Done', true);
        await assert.rejects(h.poll(), /stopped/);
      } else await h.poll();
      assert.equal(h.row('T-1').status, 'Done', stop);
      await changes['a comment of a person'][0](h);
      if (stop === stops[2] || stop === stops[3]) {
        stopAt('Ready for Review', stop === stops[3]);
        await assert.rejects(h.poll(), /stopped/);
      }
      await h.close();

      let restarted = open({
        rows: [],
        dir: h.dir,
      });
      for (let poll = 0; poll < 3; poll++) await restarted.poll();
      assertSetBack(restarted, /a person wrote/, stop);
      await assertOwnerCloses(restarted, stop);
    }
  });

  it('asks the dispatcher behind the runtime fence as well', async () => {
    let options = {
      queueOptions: {
        eligibleStatuses: [
          'New',
        ],
        donePatch: {
          status: 'Ready for Review',
        },
        fence: {
          isCurrent: () => true,
          assertCurrent() {},
        },
      },
    };
    let h = await finished(options);
    await h.poll();
    await h.poll();
    assert.equal(h.row('T-1').status, 'Done');
    assert.equal(h.card().columnId, 'done');
  });
});

describe('the line of MAIN', () => {
  it('counts once, in the exact words and outside a code block', () => {
    assert.equal(leavesNothingOpen(ACCEPTED), true);
    assert.equal(leavesNothingOpen(`\`\`\`\n${OPEN_LINE}\n\`\`\`\nWORKFLOW_RESULT: completed`), false);
    assert.equal(leavesNothingOpen(`${ACCEPTED}\n${OPEN_LINE}`), false);
    assert.equal(leavesNothingOpen(ACCEPTED.replace('failure', 'failure except one')), false);
  });
});
