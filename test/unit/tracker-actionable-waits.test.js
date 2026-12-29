import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';

const CARD = 'tracker-review';
const WHY = 'Browser check blocked by the process guard';
const DONE = 'WORKFLOW_RESULT: completed';

let harness;
let card = () => harness.service.getCard(CARD);
let row = () => harness.row('review');
let claimLine = () => row().notification.split('\n')[0];

async function open(dir) {
  harness = createTrackerHarness({
    dir,
    rows: [{ id: 'review', title: 'Verify the board', stage: '', notes: '' }],
    stageField: 'stage',
    queueOptions: {
      fields: { stage: 'stage', claim: 'notification', notification: 'notification', output: 'output' },
    },
    contextFields: ['notes', 'stage'],
  });
  if (!dir) useMainCoordinator(harness, 'shop');
  await harness.poll();
}

async function tick() {
  let { board, service } = harness;
  let filter = { boardId: board.id };
  await service.reconcileWorkflowRuntimeTasks(filter, undefined, { drive: true });
  await service.reconcileWorkflowEscalations(filter);
  await service.drainWorkflowQueue(board.id, {});
  await harness.poll();
}

afterEach(async () => {
  await harness.close();
  harness.remove();
});

describe('a claimed row and the return to its orchestrator', () => {
  it('shows a denied permission and remedy after restart without looping', async () => {
    await open();
    await harness.finish(CARD, [
      'WORKFLOW_RESULT: blocked',
      'ESCALATION_KIND: insufficient_permission',
      'ESCALATION_DETAIL: ' + WHY,
      'ESCALATION_SUGGESTION: Return a scoped browser result.',
    ].join('\n'));
    await tick();
    assert.equal(card().metadata.orchestratorBlock.cause, 'insufficient_permission');
    let dir = harness.dir;
    await harness.close();
    await open(dir);
    await tick();
    assert.equal(row().status, 'In progress');
    assert.match(row().notification, /process guard.*MAIN.*scoped browser result/);
    assert.equal(harness.pool.calls.length, 0);
    assert.equal(harness.alerts.length, 0);
  });

  for (let target of ['card', 'run', 'task', 'foreign', 'missing', 'malformed']) {
    it(`surfaces ${target} instead of silently waiting or asking the owner`, async () => {
      await open();
      let run = harness.runOf(CARD);
      let ids = { card: CARD, run: run.id, task: run.taskIds[0], foreign: 'foreign' };
      harness.sg.set('tasks/foreign', { status: 'running', delegatedBy: 'another-turn' });
      let request = target === 'missing' ? `ESCALATION_DETAIL: ${WHY}`
        : target === 'malformed' ? `WAIT_FOR: ${WHY}` : `WAIT_FOR: ${ids[target]} | ${WHY}`;
      await harness.finish(CARD, `${request}\n${DONE}`);
      await tick();
      await tick();
      let stop = card().metadata.orchestratorBlock;
      let code = target === 'missing' ? 'missing_decision' : 'invalid_wait';
      assert.equal(stop.code, ['card', 'run', 'task'].includes(target) ? 'invalid_self_wait' : code);
      assert.ok(stop.detail.includes(WHY));
      assert.equal(row().status, 'In progress');
      assert.match(row().stage, /MAIN/);
      assert.match(row().notification, /process guard.*authorized project child/);
      assert.deepEqual(card().dependsOn, []);
      assert.equal(harness.pool.calls.length, 1);
      assert.equal(harness.alerts.length, 0);
    });
  }

  for (let status of ['done', 'error']) {
    it(`delivers one ${status} verification result after restart without approving it`, async () => {
      await open();
      let run = harness.runOf(CARD);
      let claim = claimLine();
      assert.ok(claim);
      assert.match(harness.pool.calls[0].system_prompt, /authorized project executor/);
      let operation = {
        id: 'browser-check', delegatedBy: run.taskIds[0], agentSlug: 'qa', status: 'queued',
      };
      harness.sg.set('tasks/browser-check', operation);
      await harness.finish(CARD, `WAIT_FOR: browser-check | ${WHY}\n${DONE}`);
      await tick();
      assert.equal(row().status, 'In progress');
      assert.match(row().notification, /qa.*process guard.*Return.*browser-check/);
      assert.equal(harness.service.cardWaiting(CARD).wakeOn, 'return');
      assert.equal(harness.pool.calls.length, 1);
      await harness.close();
      await open(harness.dir);
      await tick();
      assert.equal(harness.pool.calls.length, 0);
      assert.equal(claimLine(), claim);
      harness.sg.merge('tasks/browser-check', { status: 'running' });
      await tick();
      assert.equal(harness.pool.calls.length, 0);
      let { sg } = harness;
      let text = status === 'done' ? 'Measured five columns' : 'Access denied';
      let chat = sg.createChat({ name: 'Verification' });
      let result = { ...operation, status, chatId: chat.id, events: [{ text: 'tool tail' }] };
      sg.set('tasks/browser-check', { ...result, softTimeout: true, pid: process.pid });
      await tick();
      assert.equal(harness.pool.calls.length, 0);
      sg.updateChatTask(chat.id, operation.id);
      sg.set('tasks/browser-check', result);
      await tick();
      assert.equal(harness.pool.calls.length, 0);
      sg.appendChatMessage(chat.id, { role: 'agent', taskId: operation.id, text });
      sg.updateChatTask(chat.id, null);
      await tick();
      sg.set('tasks/browser-check', result);
      await tick();
      assert.equal(harness.pool.calls.length, 1);
      assert.equal(harness.runOf(CARD).status, 'running');
      assert.ok(harness.pool.calls[0].prompt.includes(text));
      assert.doesNotMatch(harness.pool.calls[0].prompt, /tool tail/);
      assert.equal(card().metadata.orchestratorWait, undefined);
      assert.equal(card().metadata.awaitingAcceptance, undefined);
      assert.equal(card().metadata.returns.filter(item => item.payload?.operation).length, 1);
      assert.doesNotMatch(row().notification, /process guard/);
      assert.equal(claimLine(), claim);
      assert.equal(row().status, 'In progress');
      assert.equal(harness.alerts.length, 0);
    });
  }

  it('keeps a terminal result past the purge deadline until its return is recorded', async () => {
    await open();
    let delegatedBy = harness.runOf(CARD).taskIds[0];
    harness.sg.set('tasks/late', { delegatedBy, status: 'running' });
    await harness.finish(CARD, `WAIT_FOR: late | ${WHY}\n${DONE}`);
    harness.sg.merge('tasks/late', { status: 'done', completedAt: 10 });
    await harness.close();
    await open(harness.dir);
    await tick();
    assert.match(harness.pool.calls[0].prompt, /get_task_result for late/);
    assert.equal(card().metadata.orchestratorWait, undefined);
    await tick();
    assert.equal(harness.pool.calls.length, 1);
  });

  it('does not turn a suspended worker into a successful check', async () => {
    await open();
    let delegatedBy = harness.runOf(CARD).taskIds[0];
    harness.sg.set('tasks/check', { delegatedBy, status: 'running' });
    await harness.finish(CARD, `WAIT_FOR: check | ${WHY}\n${DONE}`);
    harness.sg.merge('tasks/check', { status: 'done', suspended: { at: 1000 } });
    await tick();
    // The orchestrator that set the wait hears of it once.
    assert.equal(harness.pool.calls.length, 2);
    assert.match(harness.pool.calls[1].prompt, /suspended[^]*Reconcile task check/);
    await harness.finish(CARD, `WAIT_FOR: check | ${WHY}\n${DONE}`);
    await tick();
    assert.equal(harness.pool.calls.length, 2);
    assert.match(row().notification, /cannot wait for check/);
    assert.equal(row().status, 'In progress');
    assert.equal(harness.alerts.length, 0);
  });

  it('does not call a missing worker a successful verification after restart', async () => {
    await open();
    let run = harness.runOf(CARD);
    harness.sg.set('tasks/lost-check', { status: 'running', delegatedBy: run.taskIds[0] });
    await harness.finish(CARD, `WAIT_FOR: lost-check | ${WHY}\n${DONE}`);
    await harness.close();
    await open(harness.dir);
    await tick();
    await tick();
    assert.equal(harness.pool.calls.length, 1);
    assert.match(harness.pool.calls[0].prompt, /lost-check ended: lost/);
    assert.equal(row().status, 'In progress');
    assert.equal(card().metadata.awaitingAcceptance, undefined);
  });

  it('restores a declared edge when the backend stopped before linking it', async () => {
    await open();
    harness.readyCard('base', { projectId: 'shop', columnId: 'needs-decision' });
    let { sg } = harness;
    let commit = sg.commit.bind(sg);
    sg.commit = (ops, ...args) => {
      let result = commit(ops, ...args);
      if (ops.some(op => op.value?.metadata?.orchestratorWait?.linkPending)) {
        throw new Error('Stopped after settlement');
      }
      return result;
    };
    await assert.rejects(harness.finish(CARD,
      `WAIT_FOR: base, ${CARD} | Await the base\n${DONE}`), /Stopped after settlement/);
    sg.commit = commit;
    await harness.close();
    await open(harness.dir);
    await tick();
    assert.deepEqual(card().dependsOn.map(dep => dep.cardId), ['base']);
    assert.match(row().notification, /Await the base.*Self dependency refused/);
    assert.equal(harness.pool.calls.length, 0);
    harness.moveCard('base', 'done');
    await tick();
    await tick();
    assert.equal(harness.pool.calls.length, 1);
    assert.equal(card().metadata.orchestratorWait, undefined);
  });

  it('wakes on the named upstream run without linking to its whole card', async () => {
    await open();
    harness.readyCard('upstream', {
      projectId: 'shop', columnId: 'in-progress', owner: 'backend-engineer',
    });
    await harness.service.orchestrateWorkItem({ cardId: 'upstream', force: true });
    let run = harness.runOf('upstream');
    await harness.finish(CARD, `WAIT_FOR: ${run.id} | Review the artifact\n${DONE}`);
    await tick();
    assert.ok(row().notification.includes(run.id));
    assert.deepEqual(card().dependsOn, []);
    await harness.finish('upstream', DONE);
    await tick();
    await tick();
    assert.equal(harness.service.getRunsForCard(CARD).length, 2);
    assert.equal(row().status, 'In progress');
    assert.equal(card().metadata.orchestratorWait, undefined);
  });

  it('keeps capacity and quota visible on a claimed row until admission', async () => {
    await open();
    let claim = claimLine();
    await harness.finish(CARD, `ESCALATION_DETAIL: ${WHY}\n${DONE}`);
    harness.readyCard('other', { projectId: 'shop' });
    await harness.service.orchestrateWorkItem({ cardId: 'other', force: true });
    harness.service.replyToCard({
      cardId: CARD, body: 'Use the authorized route.', replyId: 'route',
    });
    await tick();
    let [entry] = harness.service.listQueueEntries(harness.board.id);
    for (let [reason, message, expected] of [
      ['host_cpu', 'Host is constrained', /host_cpu.*Scheduler retries/],
      ['quota', 'Codex quota window exhausted', /Codex limit, resets.*Scheduler retries/],
    ]) {
      harness.sg.merge(`workflowQueueEntries/${entry.admissionId}`, {
        capacityWait: { reason, message, since: 1000, retryAt: harness.clock.value + 60000 },
      }, 'test');
      await harness.poll();
      assert.equal(row().status, 'In progress');
      assert.match(row().notification, expected);
      assert.equal(claimLine(), claim);
      assert.equal(harness.alerts.length, 0);
    }
  });

  it('asks only for a genuine owner choice, then consumes one tracker reply', async () => {
    await open();
    let claim = claimLine();
    await harness.finish(CARD, 'ESCALATION_DETAIL: Allow publication?\nWORKFLOW_RESULT: needs_human');
    await tick();
    assert.equal(row().status, 'Waiting for user');
    assert.match(row().notification, /Allow publication/);
    harness.editRow('review', { notes: 'Keep it local.' });
    await harness.settle();
    await tick();
    await harness.settle();
    await tick();
    assert.equal(harness.pool.calls.length, 2);
    assert.equal(row().status, 'In progress');
    assert.equal(claimLine(), claim);
    assert.match(card().metadata.humanAnswer.answer, /Keep it local/);
    assert.equal(harness.alerts.filter(a => a.reason === 'task_needs_decision').length, 1);
  });
});
