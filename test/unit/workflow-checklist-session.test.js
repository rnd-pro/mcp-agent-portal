import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { CONTINUATION_MESSAGE, checklistCounters } from '../../src/iso/workflow-checklist.js';
import { normalizeWorkflowBoardPayload } from '../../web/services/workflow-board.js';
import { createInspectorFactRows } from '../../web/panels/WorkflowBoard/workflow-card-inspector-facts.js';
import { CARD, DONE, useChecklistBoard } from './fixtures/checklist-loop-board.js';

describe('checklist loop sessions, counters and switch', () => {
  let board = useChecklistBoard();
  let {
    assigned,
    card,
    changeWork,
    pass,
    runs,
    settle,
    settleOnly,
    stop,
  } = board;

  it('starts a new session with the full context when the last one is too long', async () => {
    await assigned(['one', 'two', 'three'], { freshSessionTokens: 200_000 });
    await stop(`ITEM C1: DONE - test one passes\nITEM C2: TRIED - selector missing\n${DONE}`, { usage: { contextTokens: 199_999 } });
    let resumed = board.harness.pool.calls.at(-1);
    assert.equal(resumed.session_id, 'session-loop');
    await stop(`Report of round two.\nITEM C2: TRIED - selector still missing\n${DONE}`, { usage: { contextTokens: 200_000 } });
    for (let index = 0; index < 3; index++) await pass();
    let call = board.harness.pool.calls.at(-1);
    assert.equal(runs('execute').length, 3, 'one run');
    assert.equal(call.session_id, undefined);
    assert.deepEqual([call.route?.model, call.route?.provider, call.agent_slug, call.cwd],
      [resumed.route?.model, resumed.route?.provider, resumed.agent_slug, resumed.cwd]);
    for (let part of [
      'Work item.',
      'Acceptance criteria:',
      'Do the work.',
      '- [x] C1: one\n  Evidence: test one passes',
      '- C2: tried 2x, last: selector still missing',
      `${CONTINUATION_MESSAGE}\n- [ ] C2: two\n- [ ] C3: three`,
      'ITEM C2: DONE - <evidence',
      'Report of round two.',
      'Safety rules of every execute run:',
    ]) assert.ok(call.prompt.includes(part), part);
    let run = board.harness.runOf(CARD);
    assert.equal(run.sessionContinuity.reason, 'context_too_large');
    assert.equal(run.checklistRound.previousContextTokens, 200_000);
    assert.equal(runs('orchestrate').length, 1);
    board.harness.sg.updateChatSession(card().entityRefs.chatId, 'session-fresh');
    await stop(`ITEM C2: DONE - ok\n${DONE}`, { usage: { contextTokens: 40_000 } });
    assert.equal(board.harness.pool.calls.at(-1).session_id, 'session-fresh', 'the new session goes on');
  });

  it('keeps the rejected findings in a new session after a failed audit', async () => {
    await assigned(['one', 'two'], { freshSessionTokens: 1_000 });
    await stop(`ITEM C1: DONE - a\nITEM C2: DONE - b\n${DONE}`, { usage: { contextTokens: 5_000 } });
    await pass();
    await stop('ITEM C2: FAIL - light mode is broken\nCOMPLETION_PROOF: FAIL');
    await pass();
    let call = board.harness.pool.calls.at(-1);
    assert.equal(call.session_id, undefined);
    assert.ok(call.prompt.includes('- [ ] C2: two\n  Rejected by the audit: light mode is broken'));
    assert.ok(call.prompt.includes('- [x] C1: one\n  Evidence: a'));
  });

  it('keeps the session when its size is unknown or the limit is off', async () => {
    await assigned(['one', 'two', 'three'], { freshSessionTokens: null });
    await stop(`ITEM C1: DONE - ok\n${DONE}`, { usage: { contextTokens: 900_000 } });
    assert.equal(board.harness.pool.calls.at(-1).session_id, 'session-loop');
    await stop(`ITEM C2: DONE - ok\n${DONE}`);
    assert.equal(board.harness.pool.calls.at(-1).session_id, 'session-loop');
  });

  it('counts continuations, idle rounds, fresh sessions, returns, runs, tokens and cost from the run records', async () => {
    await assigned(['one', 'two'], { freshSessionTokens: 100 });
    await stop(`ITEM C1: DONE - ok\n${DONE}`, {
      tokens: 1_000,
      cost: 0.5,
      usage: { contextTokens: 100 },
    });
    await stop(`Nothing yet.\n${DONE}`, {
      tokens: 500,
      cost: 0.25,
    });
    await stop(`ITEM C2: BLOCKED - no browser\n${DONE}`);
    await pass();
    let counters = checklistCounters(board.harness.service.getWorkflowCardDetail({ cardId: CARD }).card);
    assert.deepEqual(counters, {
      continuations: 2,
      orchestratorRuns: 2,
      executorRuns: 3,
      idleRounds: 2,
      freshSessions: 1,
      returns: { blocked: 1 },
      auditFailures: 0,
      tokens: 1_500,
      cost: 0.75,
      unknownCostRuns: 3,
    });
  });

  it('gives the web board the settings, on or off, and shows the counters on every card of such a board', async () => {
    await assigned(['one'], { enabled: false });
    let detail = board.harness.service.getWorkflowCardDetail({ cardId: CARD }).card;
    let webBoard = normalizeWorkflowBoardPayload(board.harness.service.getBoardProjection({}));
    assert.equal(webBoard.automation.checklistLoop.enabled, false);
    let row = shown => createInspectorFactRows(detail, shown).find(item => item.key === 'checklistLoop');
    assert.match(row(webBoard).value, /orchestrator runs 1 · executor runs 1/);
    assert.equal(row(null), undefined);
  });

  it('keeps the old behaviour while the switch is off', async () => {
    await assigned(['one', 'two'], null);
    assert.equal(card().metadata.checklist, undefined);
    assert.doesNotMatch(board.harness.pool.calls.map(call => call.prompt).join('\n'), /Checklist: write|ITEM C1/);
    await stop(`ITEM C1: DONE - ok\n${DONE}`);
    await pass();
    assert.equal(runs('execute').length, 1);
    assert.equal(board.harness.runOf(CARD).roleRouting.stage, 'orchestrate', 'every stop goes to the orchestrator');
    assert.equal(runs('execute')[0].checklistRound, null);
  });

  /** The orchestrator, on a board without the loop, returns the card with a new plan. */
  async function rework(plan) {
    await pass();
    assert.equal(board.harness.runOf(CARD).roleRouting.stage, 'orchestrate');
    let turn = board.harness.pool.calls.at(-1).prompt;
    await stop(`${plan}\nNEXT_STAGE: execute`);
    assert.equal(board.harness.runOf(CARD).roleRouting.stage, 'execute');
    return turn;
  }

  it('starts a rework in a new session when the last context is too long and the loop was never set', async () => {
    await assigned(['one'], null);
    changeWork('first');
    await stop(`First part.\n${DONE}`, { usage: { contextTokens: 149_999 } });
    await rework('Plan two.');
    assert.equal(board.harness.pool.calls.at(-1).session_id, 'session-loop');
    changeWork('second');
    await stop(`Second part.\n${DONE}`, { usage: { contextTokens: 150_000 } });
    await rework('Plan three.');
    let call = board.harness.pool.calls.at(-1);
    assert.equal(call.session_id, undefined);
    assert.equal(board.harness.runOf(CARD).sessionContinuity.reason, 'context_too_large');
    for (let part of [
      'Work item.',
      'Acceptance criteria:',
      'Plan three.',
      'This session does not hold the previous executor run.',
      'Second part.',
      'Safety rules of every execute run:',
    ]) assert.ok(call.prompt.includes(part), part);
  });

  it('keeps the session and passes revised plans after checks on unchanged files, reporting repeated versions', async () => {
    let notice = /The last (\d+) completed executor runs recorded the same work version/;
    await assigned(['one'], null);
    changeWork('first');
    await stop(`First part.\n${DONE}`);
    assert.doesNotMatch(await rework('Plan two.'), notice);
    assert.equal(board.harness.pool.calls.at(-1).session_id, 'session-loop');
    await stop('Package checks passed. Browser verification pending.\nWORKFLOW_RESULT: needs_follow_up');
    assert.doesNotMatch(await rework('Plan three.'), notice);
    let call = board.harness.pool.calls.at(-1);
    assert.equal(call.session_id, 'session-loop');
    assert.equal(call.prompt.split('Plan three.').length, 2);
    assert.doesNotMatch(call.prompt, /Plan two\.|This session does not hold the previous executor run/);
    await stop('Browser launch verified. Lease check pending.\nWORKFLOW_RESULT: needs_follow_up');
    assert.equal((await rework('Plan four.')).match(notice)?.[1], '2');
    assert.equal(board.harness.pool.calls.at(-1).session_id, 'session-loop');
    assert.equal(runs('execute').some(run => run.sessionContinuity?.leftSession), false);
    changeWork('second');
    await stop(`Second part.\n${DONE}`);
    assert.doesNotMatch(await rework('Plan five.'), notice);
    assert.equal(board.harness.pool.calls.at(-1).session_id, 'session-loop');
  });

  it('keeps the session of a first blocked run, which the rework answers', async () => {
    await assigned(['one'], null);
    changeWork('first');
    await stop(`First part.\n${DONE}`);
    await rework('Plan two.');
    await stop(`${'Report. '.repeat(750)}\nESCALATION_KIND: insufficient_context\nESCALATION_DETAIL: Which port?\nWORKFLOW_RESULT: blocked`);
    board.harness.clock.value += 3_600_000;
    await rework('Use port 8080.');
    assert.equal(board.harness.pool.calls.at(-1).session_id, 'session-loop');
  });

  it('keeps the session when the first executor only inspected the work', async () => {
    await assigned(['one'], null);
    await stop(`Inspected the existing configuration.\n${DONE}`);
    await rework('Plan two.');
    assert.equal(board.harness.pool.calls.at(-1).session_id, 'session-loop');
  });

  it('keeps the session of an automatic continuation after a round without a change', async () => {
    await assigned(['one', 'two']);
    changeWork('first');
    await stop(`ITEM C1: DONE - ok\n${DONE}`);
    await stop(`Nothing yet.\n${DONE}`);
    assert.equal(runs('execute').length, 3);
    assert.equal(board.harness.pool.calls.at(-1).session_id, 'session-loop');
  });

  it('runs an already decided continuation after the switch goes off, then returns to the orchestrator', async () => {
    await assigned(['one', 'two', 'three']);
    settle(`ITEM C1: DONE - ok\n${DONE}`);
    await settleOnly();
    let loop = board.harness.service.ensureBoard().automation.checklistLoop;
    board.harness.service.updateWorkflowBoard({
      patch: {
        automation: {
          checklistLoop: {
            ...loop,
            enabled: false,
          },
        },
      },
      actor: 'test',
      reason: 'test',
    });
    await pass();
    assert.equal(runs('execute').length, 2);
    assert.ok(board.harness.pool.calls.at(-1).prompt.startsWith(CONTINUATION_MESSAGE));
    await stop(`ITEM C2: DONE - ok\n${DONE}`);
    await pass();
    assert.equal(runs('execute').length, 2);
    assert.equal(board.harness.runOf(CARD).roleRouting.stage, 'orchestrate');
  });

  it('keeps the settings of a board that switched the loop off', async () => {
    await assigned(['one', 'two'], {
      enabled: false,
      noProgressRounds: 1,
    });
    assert.equal(board.harness.service.ensureBoard().automation.checklistLoop.noProgressRounds, 1);
    assert.equal(card().metadata.checklist, undefined);
  });

  it('gives every execute run the safety rules, resumed or not, and no other stage', async () => {
    await assigned(['one', 'two']);
    await stop(`ITEM C1: DONE - ok\n${DONE}`);
    let marker = 'Safety rules of every execute run:';
    assert.deepEqual(board.harness.pool.calls.map(call => call.prompt.split(marker).length - 1), [0, 1, 1]);
    for (let call of board.harness.pool.calls.slice(1)) {
      assert.match(call.prompt, /read-only observation.*Working Profile, Agent Permissions and active tools/);
      assert.match(call.prompt, /tests and active probes.*never against a live app/);
      assert.match(call.prompt, /Reuse applicable results.*Respect refusals/);
    }
    assert.equal(board.harness.pool.calls.at(-1).fallback_prompt, undefined);
  });
});
