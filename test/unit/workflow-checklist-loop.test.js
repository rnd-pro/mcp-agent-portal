import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { CONTINUATION_MESSAGE } from '../../src/iso/workflow-checklist.js';
import { CARD, DONE, useChecklistBoard } from './fixtures/checklist-loop-board.js';

describe('checklist loop on the board', () => {
  let board = useChecklistBoard();
  let {
    assertReturned,
    assigned,
    card,
    changeWork,
    openIds,
    pass,
    queued,
    returnCause,
    runs,
    setTask,
    settle,
    settleOnly,
    stop,
  } = board;

  it('resumes the same session with the exact message and only the remaining items', async () => {
    await assigned(['settings page', 'chat page', 'board page']);
    await stop(`Settings work.\nITEM C1: DONE - measured, 12 ms\n${DONE}`);
    let call = board.harness.pool.calls.at(-1);
    assert.equal(CONTINUATION_MESSAGE, 'Task resumed automatically because not all assigned checklist items are complete. '
      + 'Continue with the remaining items:');
    assert.ok(call.prompt.startsWith(`${CONTINUATION_MESSAGE}\n- [ ] C2: chat page\n- [ ] C3: board page\n\nEnd your final answer`));
    assert.match(call.prompt, /^ITEM C2: DONE - <evidence/m, 'the report format is repeated');
    assert.doesNotMatch(call.prompt, /settings page/);
    assert.equal(call.session_id, 'session-loop');
    assert.ok(call.fallback_prompt.includes(`${CONTINUATION_MESSAGE}\n- [ ] C2: chat page`), 'a lost session gets the message too');
    assert.equal(runs('orchestrate').length, 1);
    assert.equal(runs('execute').length, 2);
  });

  it('makes ten productive continuations without an orchestrator run and on one model, then hands off to the audit', async () => {
    let items = Array.from({ length: 11 }, (_, index) => `page ${index + 1}`);
    await assigned(items);
    for (let index = 1; index <= 10; index++) {
      await stop(`ITEM C${index}: DONE - page ${index} measured\n${DONE}`);
      assert.equal(runs('execute').length, index + 1);
      assert.equal(board.harness.pool.calls.at(-1).session_id, 'session-loop');
    }
    assert.equal(runs('orchestrate').length, 1);
    assert.equal(new Set(board.harness.pool.calls.slice(1).map(call => call.route?.model ?? call.model)).size, 1);
    await stop(`ITEM C11: DONE - page 11 measured\n${DONE}`);
    await pass();
    let run = board.harness.runOf(CARD);
    assert.equal(run.roleRouting.stage, 'audit');
    assert.equal(card().columnId, 'quality-audit', 'marks alone do not finish the card');
    assert.match(board.harness.pool.calls.at(-1).prompt, /Treat them as unverified:\n- C1: page 1\n {2}Claimed: page 1 measured/);
    assert.notEqual(board.harness.pool.calls.at(-1).session_id, 'session-loop', 'the audit does not run in the executor session');
    assert.equal(runs('orchestrate').length, 1);
  });

  it('counts a new work version as progress without any mark, and one already seen as none', async () => {
    await assigned(['large refactoring'], { itemAttempts: 99 });
    for (let index = 1; index <= 6; index++) {
      changeWork(`file-${index}`);
      await stop(`Part ${index}.\nITEM C1: TRIED - part ${index} of many\n${DONE}`);
      assert.equal(runs('execute').length, index + 1);
      assert.equal(card().metadata.checklist.idleRounds, 0);
    }
    fs.rmSync(path.join(card().metadata.worktree.path, 'file-6'));
    await stop(`Reverted.\nITEM C1: TRIED - reverted\n${DONE}`);
    assert.equal(card().metadata.checklist.idleRounds, 1, 'back to version five is no progress');
    assert.equal(runs('orchestrate').length, 1);
  });

  it('starts one run per continuation across repeated passes, parallel passes and a late duplicate completion', async () => {
    await assigned(['one', 'two']);
    let first = board.harness.runOf(CARD);
    settle(`ITEM C1: DONE - ok\n${DONE}`);
    await Promise.all([pass(), pass(), pass()]);
    for (let index = 0; index < 5; index++) await pass();
    assert.equal(runs('execute').length, 2);
    // The completion of the first run arrives again, with another text, while the second run works.
    for (let id of first.taskIds) setTask(id, 'completed', `ITEM C2: DONE - late\n${DONE}`);
    await pass();
    assert.deepEqual(openIds(), ['C2']);
    assert.equal(runs('execute').length, 2);
    assert.equal(queued().length, 0);
  });

  for (let moment of ['queued', 'before the queue entry']) {
    it(`continues once after a restart, ${moment}`, async () => {
      await assigned(['one', 'two']);
      settle(`ITEM C1: DONE - ok\n${DONE}`);
      await settleOnly();
      assert.equal(queued().length, 1);
      if (moment !== 'queued') {
        for (let key of Object.keys(board.harness.sg.get('workflowQueueEntries'))) board.harness.sg.del(`workflowQueueEntries/${key}`);
        assert.equal(queued().length, 0);
      }
      await board.restart();
      for (let index = 0; index < 3; index++) await pass();
      assert.equal(runs('execute').length, 2);
      assert.equal(runs('orchestrate').length, 1);
      assert.ok(board.harness.pool.calls[0].prompt.startsWith(CONTINUATION_MESSAGE));
      assert.equal(board.harness.pool.calls.length, 1);
    });
  }

  it('reopens only the items a failed audit names, adds its new finding and resumes the executor', async () => {
    await assigned(['one', 'two']);
    await stop(`ITEM C1: DONE - a\nITEM C2: DONE - b\n${DONE}`);
    await pass();
    assert.equal(board.harness.runOf(CARD).roleRouting.stage, 'audit');
    await stop('ITEM C2: FAIL - light mode is broken\nITEM NEW: FAIL - no focus ring\nCOMPLETION_PROOF: FAIL');
    await pass();
    assert.deepEqual(openIds(), ['C2', 'C3']);
    let call = board.harness.pool.calls.at(-1);
    assert.equal(board.harness.runOf(CARD).roleRouting.stage, 'execute');
    assert.equal(call.session_id, 'session-loop');
    assert.ok(call.prompt.startsWith(`${CONTINUATION_MESSAGE}\n- [ ] C2: two\n`
      + '  Rejected by the audit: light mode is broken\n- [ ] C3: no focus ring\n'));
    assert.equal(runs('orchestrate').length, 1);
    await stop(`ITEM C2: DONE - b\nITEM C3: DONE - ring visible\n${DONE}`);
    assert.deepEqual(openIds(), ['C2'], 'the rejected evidence does not count again');
  });

  it('does not accept a PASS that names a failed item', async () => {
    await assigned(['one']);
    await stop(`ITEM C1: DONE - a\n${DONE}`);
    await pass();
    await stop('ITEM C1: FAIL - not covered\nCOMPLETION_PROOF: PASS');
    await pass();
    assert.equal(board.harness.runOf(CARD).roleRouting.stage, 'execute');
    assert.deepEqual(openIds(), ['C1']);
  });

  it('gives a second rejection of one item to the orchestrator', async () => {
    await assigned(['one']);
    for (let evidence of ['a', 'b']) {
      await stop(`ITEM C1: DONE - ${evidence}\n${DONE}`);
      await pass();
      assert.equal(board.harness.runOf(CARD).roleRouting.stage, 'audit');
      await stop('ITEM C1: FAIL - wrong\nCOMPLETION_PROOF: FAIL');
      await pass();
    }
    assert.equal(runs('execute').length, 2);
    assert.equal(runs('audit').length, 2);
    assert.equal(card().metadata.escalation.kind, 'rework');
  });

  it('gives an audit failure that names no item to the orchestrator', async () => {
    await assigned(['one']);
    await stop(`ITEM C1: DONE - a\n${DONE}`);
    await pass();
    await stop('Something is wrong.\nCOMPLETION_PROOF: FAIL');
    await pass();
    assert.equal(runs('execute').length, 1);
    assert.equal(board.harness.runOf(CARD).roleRouting.stage, 'orchestrate');
  });

  it('returns a stated blocker with its cause at once', async () => {
    await assigned(['one', 'two']);
    await stop(`ITEM C1: DONE - ok\nITEM C2: BLOCKED - environment: port 4173 is taken\n${DONE}`);
    await assertReturned('checklist_blocked', 1);
    assert.match(card().metadata.escalation.lastEscalation.detail, /C2: environment: port 4173 is taken/);
  });

  it('tells an executor that stops early from one that cannot solve an item', async () => {
    await assigned(['one']);
    await stop(`I will go on with the next step.\n${DONE}`);
    assert.equal(runs('execute').length, 2, 'a premature stop is resumed');
    await stop(`Next I will look at the page.\n${DONE}`);
    await stop(`Still planning.\n${DONE}`);
    await assertReturned('checklist_stopped_early', 3);
  });

  it('returns after the configured rounds with attempts but no progress', async () => {
    await assigned(['one', 'two'], { noProgressRounds: 3 });
    changeWork('start');
    await stop(`ITEM C1: DONE - ok\n${DONE}`);
    await stop(`ITEM C2: TRIED - timeout\n${DONE}`);
    await stop(`No report.\n${DONE}`);
    assert.equal(runs('execute').length, 4);
    await stop(`ITEM C2: TRIED - timeout again\n${DONE}`);
    await assertReturned('checklist_no_progress', 4);
  });

  it('returns an item that failed repeatedly although files keep changing', async () => {
    await assigned(['one']);
    for (let index = 1; index <= 3; index++) {
      changeWork(`try-${index}`);
      await stop(`ITEM C1: TRIED - variant ${index} fails\n${DONE}`);
    }
    await assertReturned('checklist_cannot_solve', 3);
    assert.match(card().metadata.escalation.lastEscalation.detail, /C1: one \(tried 3x, last: variant 3 fails\)/);
  });

  it('returns when the time budget is used up', async () => {
    await assigned(['one', 'two', 'three'], { maxActiveMinutes: 10 });
    let work = async (id, minutes) => {
      board.harness.clock.value += minutes * 60_000;
      await stop(`ITEM ${id}: DONE - ok\n${DONE}`);
    };
    await work('C1', 6);
    assert.equal(runs('execute').length, 2);
    await work('C2', 6);
    await assertReturned('checklist_budget', 2);
    assert.match(card().metadata.escalation.lastEscalation.detail, /12 of 10 minutes/);
  });

  for (let [name, settings, usage] of [
    ['tokens', { maxTokens: 1_000 }, { tokens: 600 }],
    ['cost', { maxCostUsd: 1 }, { cost: 0.6 }],
  ]) {
    it(`returns when the ${name} budget is used up, although the rounds are productive`, async () => {
      await assigned(['one', 'two', 'three'], settings);
      await stop(`ITEM C1: DONE - ok\n${DONE}`, usage);
      assert.equal(runs('execute').length, 2);
      await stop(`ITEM C2: DONE - ok\n${DONE}`, usage);
      await assertReturned('checklist_budget', 2);
    });
  }

  it('keeps the marks of every turn of a run', async () => {
    await assigned(['one', 'two']);
    await stop(`ITEM C1: DONE - ok\n${DONE}\n\n--- next turn of the same run ---\n\nThe dev server is stopped.`);
    assert.deepEqual(openIds(), ['C2']);
    await stop(`ITEM C2: DONE - ok\n${DONE}\n\n--- next turn of the same run ---\n\nITEM C2: BLOCKED - the background test failed`);
    await assertReturned('checklist_blocked', 2);
    assert.deepEqual(openIds(), ['C2']);
  });

  it('does not continue a paused card and continues it once after the resume', async () => {
    await assigned(['one', 'two']);
    settle(`ITEM C1: DONE - ok\n${DONE}`);
    await settleOnly();
    await board.harness.service.controlWorkItem({
      cardId: CARD,
      action: 'pause',
    });
    for (let index = 0; index < 3; index++) await pass();
    assert.equal(runs('execute').length, 1);
    await board.harness.service.resumeWorkItem({ cardId: CARD });
    for (let index = 0; index < 3; index++) await pass();
    assert.equal(runs('execute').length, 2);
  });

  it('leaves a safety stop on an unauthorized model to the orchestrator', async () => {
    await assigned(['one', 'two']);
    settle(`ITEM C1: DONE - ok\n${DONE}`, {
      status: 'error',
      error: 'not authorized',
      routeCheck: {
        checked: true,
        requested: 'model-a',
        actual: ['model-b'],
        deviations: [],
        unauthorized: ['model-b'],
        action: 'stop',
      },
    });
    for (let index = 0; index < 3; index++) await pass();
    assert.equal(returnCause(), 'route_stopped');
    assert.equal(runs('execute').length, 1);
    assert.deepEqual(openIds(), ['C1', 'C2'], 'marks of a stopped run do not count');
  });

  it('does not continue a cancelled run', async () => {
    await assigned(['one', 'two']);
    await board.harness.service.controlWorkItem({
      cardId: CARD,
      action: 'cancel',
    });
    for (let id of board.harness.runOf(CARD).taskIds) setTask(id, 'cancelled', `ITEM C1: DONE - ok\n${DONE}`);
    for (let index = 0; index < 3; index++) await pass();
    assert.equal(runs('execute').length, 1);
    assert.equal(card().metadata.checklist.continueAfter, null);
  });

  it('withdraws a queued continuation when the owner cancels between two runs', async () => {
    await assigned(['one', 'two']);
    settle(`ITEM C1: DONE - ok\n${DONE}`);
    await settleOnly();
    assert.equal(queued().length, 1);
    await board.harness.service.controlWorkItem({
      cardId: CARD,
      action: 'cancel',
    });
    for (let index = 0; index < 3; index++) await pass();
    assert.equal(runs('execute').length, 1);
    assert.equal(queued().length, 0);
  });

  it('lets an owner reply reach the orchestrator before any continuation', async () => {
    await assigned(['one', 'two']);
    board.harness.service.replyToCard({
      cardId: CARD,
      body: 'Do the second item differently.',
      actor: 'human',
    });
    await stop(`ITEM C1: DONE - ok\n${DONE}`);
    await pass();
    assert.equal(runs('execute').length, 1);
    assert.equal(board.harness.runOf(CARD).roleRouting.stage, 'orchestrate');
  });
});
