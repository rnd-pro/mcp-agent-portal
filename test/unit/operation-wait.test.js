// A card that waits for one running task or run hears every other news at once, and keeps the wait beside it.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { pauseTree, WORKFLOW_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';
import { declaredWait } from '../../src/node/orchestration/turn-wait.js';
import { AGENT, HUMAN, MAIN, closeTasks, open, started } from './fixtures/tracker-task-board.js';

afterEach(closeTasks);

const WAIT = 'WAIT_FOR: check | the browser check\nWORKFLOW_RESULT: completed';
const KEEP = 'Noted.\nWORKFLOW_RESULT: completed';

let operationOf = h => h.card().metadata.orchestratorWait?.operation?.id;

function runCheck(h) {
  h.sg.set('tasks/check', {
    id: 'check',
    delegatedBy: h.runOf(MAIN).taskIds[0],
    agentSlug: 'qa',
    status: 'running',
    pid: process.pid,
    startedAt: h.clock.value,
  });
}

// MAIN waits for a check it has delegated, while its child card "a" is open.
async function waiting() {
  let h = open();
  await h.poll();
  await h.split(['a']);
  runCheck(h);
  await h.finish(MAIN, WAIT);
  await h.tick();
  assert.equal(operationOf(h), 'check');
  return h;
}

async function assertCheckReturns(h, turns) {
  assert.equal(operationOf(h), 'check', 'the wait stands after the turn');
  h.sg.merge('tasks/check', { status: 'done', completedAt: h.clock.value });
  await h.tick();
  assert.equal(h.turns().length, turns + 1);
  assert.match(h.pool.calls.at(-1).prompt, /qa task check ended: done/);
  assert.equal(operationOf(h), undefined);
}

describe('news during a wait for an operation', () => {
  it('starts one turn for a child that closed, and the result of the check still returns', async () => {
    let h = await waiting();
    let turns = h.turns().length;
    h.closeChild('a', { column: 'rejected', audit: null });
    await h.tick();
    assert.equal(h.turns().length, turns + 1);
    let { prompt } = h.pool.calls.at(-1);
    assert.match(prompt, /"Part a" closed as rejected/);
    assert.match(prompt, /still waits for task check of qa: the browser check/);
    await h.finish(MAIN, KEEP);
    await h.tick();
    assert.equal(h.card().metadata.orchestratorBlock, undefined, 'an open operation is a next step');
    await assertCheckReturns(h, turns + 1);
  });

  for (let [name, author] of Object.entries({ person: HUMAN, agent: AGENT })) {
    it(`starts one turn for a reply of a ${name} without losing the operation`, async () => {
      let h = await waiting();
      let turns = h.turns().length;
      h.service.replyToCard({ cardId: MAIN, body: 'Use the other browser.' }, author);
      await h.tick();
      assert.equal(h.turns().length, turns + 1);
      await h.finish(MAIN, WAIT);
      await h.tick();
      assert.equal(h.card().metadata.orchestratorBlock, undefined, 'the same operation can be named again');
      await assertCheckReturns(h, turns + 1);
    });
  }

  it('keeps the operation when the woken turn is lost', async () => {
    let h = await waiting();
    h.closeChild('a', { column: 'rejected', audit: null });
    await h.tick();
    let [id] = h.runOf(MAIN).taskIds;
    await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, new Map([[id, {
      id, status: 'error', error: 'Connection reset', completedAt: h.clock.value, events: [],
    }]]), { drive: true });
    h.clock.value += 3_600_000;
    h.sg.merge('tasks/check', { startedAt: h.clock.value });
    await h.tick();
    assert.equal(operationOf(h), 'check');
  });

  it('keeps the operation over a question to the owner', async () => {
    let h = await waiting();
    h.service.replyToCard({ cardId: MAIN, body: 'Look at the fonts.' }, HUMAN);
    await h.tick();
    await h.finish(MAIN, 'ESCALATION_DETAIL: Which font?\nWORKFLOW_RESULT: needs_human');
    await h.tick();
    await h.poll();
    assert.equal(h.row('T-1').status, 'Waiting for user');
    assert.equal(operationOf(h), 'check');
    h.service.replyToCard({ cardId: MAIN, body: 'The serif one.' }, HUMAN);
    await h.tick();
    assert.equal(h.runOf(MAIN).status, 'running');
    assert.equal(operationOf(h), 'check');
  });

  it('shows the question of a child on the row before the own wait', async () => {
    let h = await waiting();
    await h.finish('a', 'ESCALATION_DETAIL: Which color?\nWORKFLOW_RESULT: needs_human');
    await h.tick();
    if (h.runOf(MAIN).status === 'running') await h.finish(MAIN, KEEP);
    await h.tick();
    await h.poll();
    let row = h.row('T-1');
    assert.equal(row.status, 'Waiting for user');
    assert.match(row.notification, /Which color\?[^]*browser check/);
  });
});

it('ends a wait for a run whose card was deleted', async () => {
  let h = open();
  await h.poll();
  h.readyCard('upstream', { projectId: 'shop', columnId: 'in-progress', owner: 'backend-engineer' });
  await h.service.orchestrateWorkItem({ cardId: 'upstream', force: true });
  let run = h.runOf('upstream');
  await h.finish(MAIN, `WAIT_FOR: ${run.id} | the first turn of the part\nWORKFLOW_RESULT: completed`);
  assert.equal(operationOf(h), run.id);
  h.service.deleteWorkItem({ cardId: 'upstream', force: true }, HUMAN);
  await h.tick();
  assert.equal(operationOf(h), undefined);
  assert.equal(h.turns().length, 2, 'the turn that set the wait is asked first');
  assert.match(h.pool.calls.at(-1).prompt, /The card of that run was deleted/);
  assert.equal(h.card().metadata.escalation, undefined);
});

it('returns a silent task once to the orchestrator that waits for it, and then asks the owner', async () => {
  let h = open();
  await h.poll();
  runCheck(h);
  await h.finish(MAIN, WAIT);
  let hours = async count => {
    for (let hour = 0; hour < count; hour++) {
      h.clock.value += 3_600_000;
      await h.tick();
    }
  };
  await hours(1);
  assert.equal(operationOf(h), 'check');
  h.sg.merge('tasks/check', { pid: null });
  for (let hour = 0; hour < 48 && h.turns().length < 2; hour++) await hours(1);
  assert.equal(h.turns().length, 2);
  assert.match(h.pool.calls.at(-1).prompt, /No recent activity or confirmed result/);
  await h.finish(MAIN, WAIT);
  await hours(48);
  await h.poll();
  assert.equal(h.turns().length, 2);
  assert.equal(h.row('T-1').status, 'Waiting for user');
  assert.match(h.card().metadata.escalation.detail, /cannot wait for check/);
});

describe('the reason of a wait', () => {
  it('names two operations in one line as the fault', () => {
    let kinds = { one: { kind: 'task', id: 'one', actor: 'qa' }, two: { kind: 'task', id: 'two', actor: 'qa' } };
    let wait = declaredWait('WAIT_FOR: one, two | both checks', { id: 'run', cardId: 'card' }, {
      cardTarget: () => null,
      operationTarget: id => kinds[id],
      at: 1,
    });
    assert.deepEqual(wait.waitingFor, []);
    assert.match(wait.rejected[0], /cannot wait for one together with other targets/);
  });

  it('says that the card it waits for is paused', async () => {
    let h = await started(['a', 'b'], {}, item => item.patchCard('b', {}, { dependsOn: [{ cardId: 'a', releaseWhen: 'card_done' }], lifecycle: 'blocked' }));
    await pauseTree(h.service, 'a', WORKFLOW_PAUSE_REASON, HUMAN);
    await h.poll();
    let { cardStatus } = await import('../../src/node/tracker-queue/board-progress.js');
    let card = h.card('b');
    let { report } = cardStatus(h.service, card, h.service.ensureBoard(card.boardId).columns.find(item => item.id === card.columnId));
    assert.match(report.reason, /Part a \(paused\)/);
  });
});
