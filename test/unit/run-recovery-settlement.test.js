// How the recovery of a failed run ends when something else happens meanwhile: a reply, a restart of the server, a move
// or a cancel. News is read in one normal turn with the facts of the recovery, and its decision replaces the pending one.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { unreadReplies } from '../../src/node/orchestration/card-replies.js';
import { choosesNewMain } from '../../src/node/orchestration/missing-main.js';
import { recoveryFinal } from '../../src/node/orchestration/run-recovery.js';
import { NEW_LINES } from '../../src/node/orchestration/owner-answers.js';
import { NOTHING, PARENTS, fail } from './fixtures/board-stops.js';
import {
  AGENT, DAY, ENDED_PID, HOUR, HUMAN, LAYOUT, MAIN, THEME, closeTasks, decide, failedAttempt, projectSplit, recoveringProject, started,
} from './fixtures/tracker-task-board.js';

afterEach(closeTasks);

const REPLY = 'Use the other build folder.';

async function diagnosing() {
  let h = await recoveringProject();
  await h.finish(MAIN, 'Build.\nNEXT_STAGE: execute');
  await h.tick();
  let worker = h.runOf(MAIN);
  await failedAttempt(h);
  await h.tick();
  assert.equal(h.runOf(MAIN).recoveryFor, worker.id);
  return { h, worker };
}

let reply = (h, author) => h.service.replyToCard({ cardId: MAIN, body: REPLY }, author);

// The one turn that got the reply decides, and the pending decision starts nothing.
async function assertOneTurn(h, turns, facts) {
  await h.tick();
  assert.equal(h.turns().length, turns + 1, JSON.stringify(h.card().metadata.orchestratorBlock));
  let turn = h.runOf(MAIN);
  assert.deepEqual([turn.status, turn.roleRouting.stage, turn.diagnostic, turn.recoveryFor], ['running', 'orchestrate', false, null]);
  let { prompt } = h.pool.calls.at(-1);
  assert.equal(prompt.split(REPLY).length, 2, 'the reply is listed once');
  assert.match(prompt, facts);
  let item = h.card().metadata.returns.find(event => event.detail === REPLY);
  assert.equal(item.readBy, turn.id);
  assert.equal(h.card().metadata.runRecovery, undefined);
  await h.finish(MAIN, 'Go on.\nNEXT_STAGE: execute');
  await h.tick();
  assert.equal(h.turns().length, turns + 2);
  assert.equal(h.runOf(MAIN).roleRouting.stage, 'execute');
}

for (let [name, author] of Object.entries({ person: HUMAN, agent: AGENT })) {
  describe(`a reply of ${name === 'agent' ? 'an agent' : 'a person'} during a recovery`, () => {
    it('waits for the end of the diagnosis and replaces its decision', async () => {
      let { h, worker } = await diagnosing();
      let turns = h.turns().length;
      reply(h, author);
      await h.tick();
      await h.tick();
      assert.equal(h.turns().length, turns, 'nothing starts beside the diagnosis');
      assert.equal(h.card().metadata.returns.find(event => event.detail === REPLY).consumedAt, undefined);
      await h.finish(MAIN, decide(worker));
      await assertOneTurn(h, turns, /Verify the existing build without repeating setup/);
    });

    it('replaces an approved decision that has not started', async () => {
      let { h, worker } = await diagnosing();
      let turns = h.turns().length;
      await h.finish(MAIN, decide(worker));
      assert.equal(h.card().metadata.runRecovery.phase, 'approved');
      reply(h, author);
      await assertOneTurn(h, turns, /Verify the existing build without repeating setup/);
    });

    it('is read although the diagnosis ends in a stop', async () => {
      let { h, worker } = await diagnosing();
      let turns = h.turns().length;
      reply(h, author);
      await h.finish(MAIN, decide(worker, 'blocked'));
      assert.equal(h.card().metadata.orchestratorBlock, undefined);
      await assertOneTurn(h, turns, /Transcript was removed/);
    });

    it('is read although the approved attempt fails', async () => {
      let { h, worker } = await diagnosing();
      await h.finish(MAIN, decide(worker));
      await h.tick();
      let turns = h.turns().length;
      assert.equal(h.runOf(MAIN).recoveryDecision !== null, true);
      reply(h, author);
      await failedAttempt(h, 'Failed again', false);
      await assertOneTurn(h, turns, /Failed again/);
    });

    it('goes to one normal turn when it comes before the diagnosis starts', async () => {
      let h = await recoveringProject();
      await h.finish(MAIN, 'Build.\nNEXT_STAGE: execute');
      await h.tick();
      await failedAttempt(h, undefined, undefined, false);
      let turns = h.turns().length;
      assert.equal(h.card().metadata.runRecovery?.phase, 'diagnose');
      reply(h, author);
      await assertOneTurn(h, turns, /no rollout for original/);
    });
  });
}

it('gives the approved turn of a split parent the child result that came during the diagnosis', async () => {
  let { h } = await projectSplit();
  let turn = h.runOf(MAIN);
  h.patchCard('acceptance', {}, { dependsOn: [], lifecycle: 'idle' });
  await failedAttempt(h);
  await h.tick();
  assert.equal(h.runOf(MAIN).projectOrchestrator, 'main');
  await h.finish('provision', 'Provision it.\nNEXT_STAGE: execute');
  h.closeChild('acceptance', { column: 'rejected', audit: null });
  await h.tick();
  let result = () => h.card().metadata.returns.find(item => /Step acceptance.*rejected/.test(item.detail ?? ''));
  assert.equal(result().consumedAt, undefined, 'the diagnosis does not take it');
  let turns = h.turns().length;
  await h.finish(MAIN, decide(turn, 'retry_same'));
  await h.tick();
  assert.equal(h.turns().length, turns + 1);
  assert.equal(h.runOf(MAIN).recoveryDecision !== null, true);
  let { prompt } = h.pool.calls.findLast(call => call.recovery_attempt);
  assert.match(prompt, /Step acceptance.*rejected/);
  assert.match(prompt, /Verify the existing build/);
  assert.ok(result().consumedAt);
  await h.finish(MAIN, 'Go on with the others.\nWORKFLOW_RESULT: completed');
  await h.tick();
  assert.equal(h.turns().length, turns + 1, 'the result starts no second turn');
});

describe('a recovery turn that a restart of the server ended', () => {
  // The worker is gone without a result, and its process is proven ended.
  async function lose(h) {
    let [id] = h.runOf(MAIN).taskIds;
    await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, new Map([[id, {
      id, status: 'lost', pid: ENDED_PID, events: [],
    }]]), { drive: true });
    await h.tick();
  }

  let phaseOf = run => [run.projectOrchestrator, run.diagnostic, run.recoveryFor, run.recoveryDecision];

  // Twice the same turn, then the level a real failure would reach.
  async function assertRepeatedTwice(h) {
    let lost = phaseOf(h.runOf(MAIN));
    for (let time of [1, 2]) {
      let turns = h.turns().length;
      await lose(h);
      assert.equal(h.turns().length, turns + 1, JSON.stringify(h.card().metadata.orchestratorBlock));
      assert.deepEqual(phaseOf(h.runOf(MAIN)), lost, `repeat ${time}`);
    }
    await lose(h);
  }

  it('repeats a project diagnosis before it asks MAIN', async () => {
    let { h, worker } = await diagnosing();
    let diagnosis = h.runOf(MAIN);
    assert.notEqual(diagnosis.projectOrchestrator, 'main');
    await assertRepeatedTwice(h);
    assert.equal(h.runOf(MAIN).projectOrchestrator, 'main');
    assert.notEqual(h.runOf(MAIN).recoveryFor, worker.id);
  });

  it('repeats a diagnosis of MAIN before it stops', async () => {
    let h = await recoveringProject();
    await failedAttempt(h);
    await h.tick();
    assert.equal(h.runOf(MAIN).projectOrchestrator, 'main');
    await assertRepeatedTwice(h);
    assert.equal(h.card().metadata.orchestratorBlock.cause, 'run_recovery');
  });

  it('repeats an approved attempt in the conversation it has opened', async () => {
    let { h, worker } = await diagnosing();
    await h.finish(MAIN, decide(worker));
    await h.tick();
    let attempt = h.runOf(MAIN);
    assert.equal(h.pool.calls.at(-1).session_id, undefined);
    h.sg.updateChatSession(attempt.sessionChatId, 'fresh-session');
    h.sg.merge(`chats/${attempt.sessionChatId}`, { pendingTaskId: attempt.taskIds[0] }, 'test');
    await lose(h);
    assert.equal(h.pool.calls.at(-1).session_id, 'fresh-session');
    await h.finish(MAIN, 'Verified.\nWORKFLOW_RESULT: completed');
    assert.equal(h.card().metadata.runRecovery, undefined);
  });
});

describe('a recovery that was repeated in its own conversation', () => {
  // The diagnosis reported its session before the end that repeats it.
  async function repeat(h, end) {
    let [id] = h.runOf(MAIN).taskIds;
    let turns = h.turns().length;
    await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, new Map([[id, {
      id, sessionId: 'diagnosis-session', events: [], ...end(h),
    }]]), { drive: true });
    h.clock.value += 90_000;
    await h.tick();
    assert.equal(h.turns().length, turns + 1, JSON.stringify(h.card().metadata.orchestratorBlock));
    assert.equal(h.pool.calls.at(-1).session_id, 'diagnosis-session');
  }

  let ends = {
    'a restart': () => ({ status: 'lost', pid: ENDED_PID }),
    'a provider limit': h => ({ status: 'error', error: 'Usage limit', completedAt: h.clock.value, providerLimit: { until: h.clock.value + 60_000 } }),
  };
  for (let [name, end] of Object.entries(ends)) {
    for (let action of ['retry_same', 'new_session']) {
      it(`starts the approved attempt (${action}) after ${name}`, async () => {
        let { h, worker } = await diagnosing();
        await repeat(h, end);
        await h.finish(MAIN, decide(worker, action));
        await h.tick();
        let attempt = h.runOf(MAIN);
        assert.equal(h.card().metadata.orchestratorBlock, undefined);
        assert.deepEqual([attempt.status, attempt.roleRouting.stage, Boolean(attempt.recoveryDecision)], ['running', 'execute', true]);
        assert.equal(h.pool.calls.at(-1).session_id, action === 'retry_same' ? 'original-session' : undefined);
      });
    }
  }

  it('keeps a reply for the turn that starts when MAIN approved the turn of the project', async () => {
    let h = await recoveringProject();
    let turn = h.runOf(MAIN);
    await failedAttempt(h);
    await h.tick();
    assert.equal(h.runOf(MAIN).projectOrchestrator, 'main');
    reply(h, HUMAN);
    await h.finish(MAIN, decide(turn, 'retry_same'));
    let item = () => h.card().metadata.returns.find(event => event.detail === REPLY);
    await h.service.reconcileWorkflowEscalations({ boardId: h.board.id });
    assert.equal(item().consumedAt, undefined, 'only an accepted start takes it');
    await h.tick();
    assert.equal(item().readBy, h.runOf(MAIN).id);
    assert.match(h.pool.calls.at(-1).prompt, new RegExp(REPLY));
  });
});

it('reads the reply of a person at the return limit', async () => {
  let { h, worker } = await diagnosing();
  h.patchCard(MAIN, { orchestratorReturns: { count: 8 } });
  let turns = h.turns().length;
  reply(h, HUMAN);
  await h.finish(MAIN, decide(worker, 'blocked'));
  await assertOneTurn(h, turns, /Transcript was removed/);
});

it('opens the rework gate only for the turn that replaces a recovery', async () => {
  let { h, worker } = await diagnosing();
  h.moveCard(MAIN, 'quality-audit');
  let turns = h.turns().length;
  reply(h, HUMAN);
  await h.finish(MAIN, decide(worker));
  await h.service.reconcileWorkflowEscalations({ boardId: h.board.id });
  let move = context => h.service.requestWorkflowTransition({ cardId: MAIN, toColumnId: 'ready', reason: 'Work on it again.' }, context);
  assert.equal(h.card().metadata.orchestratorReturns.cause, 'recovery_replaced');
  for (let context of [AGENT, HUMAN, { ...AGENT, verifiedTaskId: worker.taskIds[0] }]) {
    assert.notEqual((await move(context)).status, 'accepted');
  }
  await h.tick();
  assert.equal(h.turns().length, turns + 1);
  assert.notEqual((await move(AGENT)).status, 'accepted');
  assert.equal((await move({ ...AGENT, verifiedTaskId: h.runOf(MAIN).taskIds[0] })).status, 'accepted');
});

it('opens the way back to the orchestrator only, not to the rejected column', async () => {
  let { h, worker } = await diagnosing();
  h.moveCard(MAIN, 'quality-audit');
  reply(h, HUMAN);
  await h.finish(MAIN, decide(worker));
  await h.tick();
  let turn = h.runOf(MAIN);
  assert.deepEqual([turn.status, turn.recoveryFor], ['running', null]);
  h.moveCard(MAIN, 'needs-decision');
  let move = toColumnId => h.service.requestWorkflowTransition({ cardId: MAIN, toColumnId, reason: 'Decided.' }, {
    ...AGENT, verifiedTaskId: turn.taskIds[0],
  });
  assert.notEqual((await move('rejected')).status, 'accepted');
  assert.equal((await move('ready')).status, 'accepted');
});

it('diagnoses a failed decision although its prerequisite is open for more than a day, and reads the reply', async () => {
  let h = await recoveringProject();
  h.readyCard('upstream', { projectId: 'shop', columnId: 'needs-decision' });
  await h.finish(MAIN, 'WAIT_FOR: upstream | its result\nWORKFLOW_RESULT: completed');
  await h.tick();
  assert.equal(h.turns().length, 1);
  for (let ms of [DAY, HOUR / 4]) {
    h.clock.value += ms;
    await h.tick();
  }
  assert.match(h.pool.calls.at(-1).prompt, /blocked on an unsatisfied dependency/);
  let failed = h.runOf(MAIN);
  await failedAttempt(h, 'Connection reset', false);
  reply(h, HUMAN);
  await h.tick();
  assert.equal(h.runOf(MAIN).recoveryFor, failed.id);
  await h.finish(MAIN, decide(failed));
  await h.tick();
  assert.deepEqual([h.turns().length, h.runOf(MAIN).status], [4, 'running']);
  assert.deepEqual(unreadReplies(h.card(), h.turns()), []);
});

describe('a card that changes while its recovery is open', () => {
  async function approved() {
    let { h, worker } = await diagnosing();
    await h.finish(MAIN, decide(worker));
    assert.equal(h.card().metadata.runRecovery.phase, 'approved');
    return h;
  }

  for (let column of ['backlog', 'ready']) {
    it(`gets one deciding turn after a move to ${column} between approval and start`, async () => {
      let h = await approved();
      let turns = h.turns().length;
      h.moveCard(MAIN, column);
      await h.tick();
      assert.equal(h.turns().length, turns + 1, JSON.stringify(h.card().metadata.orchestratorBlock));
      assert.deepEqual([h.runOf(MAIN).status, h.runOf(MAIN).recoveryFor], ['running', null]);
      assert.match(h.pool.calls.at(-1).prompt, /changed since the run failed[^]*Verify the existing build/);
    });
  }

  it('gets one deciding turn after an edit of the task', async () => {
    let h = await approved();
    let turns = h.turns().length;
    h.service.createOrUpdateCard({ id: MAIN, title: 'Another layout' }, HUMAN.principal);
    await h.tick();
    assert.equal(h.turns().length, turns + 1);
    assert.equal(h.runOf(MAIN).status, 'running');
  });

  it('keeps no recovery once it is closed', async () => {
    let h = await approved();
    h.moveCard(MAIN, 'rejected');
    await h.tick();
    assert.equal(h.card().metadata.runRecovery, undefined);
  });

  it('names who acts after a stop, and rests idle', async () => {
    let h = await approved();
    await h.service.controlWorkItem({ cardId: MAIN, action: 'stop', reason: 'Owner control' }, HUMAN);
    let { lifecycle, metadata } = h.card();
    assert.equal(lifecycle, 'idle');
    assert.equal(metadata.orchestratorBlock.actor, 'Owner');
    assert.ok(metadata.orchestratorBlock.nextAction);
    assert.equal(h.service.cardWaiting(MAIN).actor, 'Owner');
  });
});

describe('a provider limit that is reported after the run was judged', () => {
  const COOLDOWN = 3 * 3_600_000;

  async function judged() {
    let h = await recoveringProject();
    await h.finish(MAIN, 'Build.\nNEXT_STAGE: execute');
    await h.tick();
    let worker = h.runOf(MAIN);
    await failedAttempt(h, 'Stream closed', false, false);
    assert.equal(h.card().metadata.runRecovery.phase, 'diagnose');
    let until = h.clock.value + COOLDOWN;
    h.sg.set(`tasks/${worker.taskIds[0]}`, { id: worker.taskIds[0], status: 'error', providerLimit: { until } });
    return { h, until, turns: h.turns().length };
  }

  function assertDecides(h) {
    assert.deepEqual([h.runOf(MAIN).diagnostic, h.runOf(MAIN).recoveryFor], [false, null]);
    assert.match(h.pool.calls.at(-1).prompt, /A provider limit ended the run/);
  }

  it('does not hold the deciding turn of an orchestrator on another provider', async () => {
    let { h, turns } = await judged();
    await h.tick();
    assert.equal(h.turns().length, turns + 1);
    assertDecides(h);
  });

  it('holds the turn while Agent Pool refuses its own provider', async () => {
    let { h, until, turns } = await judged();
    let request = h.pool.proxy.requestFromChild;
    h.pool.proxy.requestFromChild = async (server, method, payload, timeout) => (
      payload?.name === 'delegate_task' && h.clock.value < until ? {
        isError: true,
        content: [{ type: 'text', text: `Provider "codex" cooldown active until ${new Date(until).toISOString()} after a 429/rate-limit response. Task not started.` }],
      } : request(server, method, payload, timeout));
    let { length } = h.pool.calls;
    for (let hour = 0; hour < 2; hour++) {
      await h.tick();
      h.clock.value += 3_600_000;
    }
    await h.poll();
    assert.equal(h.pool.calls.length, length, 'no turn is spent');
    assert.match(h.row('T-1').notification, /limit|cooldown/i);
    assert.equal(h.card().metadata.orchestratorBlock, undefined);
    h.clock.value = until + 60_000;
    await h.tick();
    assert.equal(h.pool.calls.length, length + 1);
    assert.equal(h.turns().filter(run => run.taskIds.length).length, turns + 1);
    assertDecides(h);
  });
});

describe('a provider without credits', () => {
  let credits = { until: null, kind: 'credits' };

  async function assertAskedOnce(h, turns) {
    for (let hour = 0; hour < 30; hour++) {
      h.clock.value += 3_600_000;
      await h.tick();
    }
    await h.poll();
    assert.equal(h.turns().length, turns, 'no run starts into it');
    assert.equal(h.row('T-1').status, 'Waiting for user');
    assert.match(h.row('T-1').notification, /has no credits left.*Add credits or choose another provider/s);
    assert.equal(h.alerts.filter(alert => alert.reason === 'task_needs_decision').length, 1);
  }

  it('stops the card without a diagnosis and asks the owner once', async () => {
    let h = await recoveringProject();
    await h.finish(MAIN, 'Build.\nNEXT_STAGE: execute');
    await h.tick();
    let run = h.runOf(MAIN);
    let turns = h.turns().length;
    await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, new Map([[run.taskIds[0], {
      id: run.taskIds[0], status: 'error', provider: 'codex', error: 'You are out of credits.', completedAt: h.clock.value,
      events: [], providerLimit: credits,
    }]]));
    assert.equal(h.card().metadata.runRecovery, undefined);
    await assertAskedOnce(h, turns);
    reply(h, HUMAN);
    await h.tick();
    assert.equal(h.turns().length, turns + 1, 'the answer lets the card go on');
  });

  it('stops a pending diagnosis when the report comes late', async () => {
    let h = await recoveringProject();
    await h.finish(MAIN, 'Build.\nNEXT_STAGE: execute');
    await h.tick();
    let [id] = h.runOf(MAIN).taskIds;
    await failedAttempt(h, 'Stream closed', false, false);
    let turns = h.turns().length;
    h.sg.set(`tasks/${id}`, { id, status: 'error', provider: 'codex', providerLimit: credits });
    await assertAskedOnce(h, turns);
  });
});

it('continues the session that answered and tells the deciding turn what may be missing', async () => {
  let h = await recoveringProject();
  let ordered = '11111111-1111-4111-8111-111111111111';
  let answered = '22222222-2222-4222-8222-222222222222';
  await h.finish(MAIN, 'Build.\nNEXT_STAGE: execute');
  await h.tick();
  let run = h.runOf(MAIN);
  h.sg.updateChatSession(run.sessionChatId, ordered);
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, new Map([[run.taskIds[0], {
    id: run.taskIds[0], status: 'done', completedAt: h.clock.value, events: [{ text: 'Built.\nWORKFLOW_RESULT: completed' }],
    sessionChange: { provider: 'claude', requestedSessionId: ordered, actualSessionId: answered, evidence: 'other_session' },
  }]]));
  assert.equal(h.sg.readWorkingChat(run.sessionChatId).sessionId, answered);
  assert.equal(h.sg.get(`workflowRuns/${run.id}`).status, 'completed', 'the answer is kept');
  reply(h, HUMAN);
  await h.tick();
  assert.equal(h.runOf(MAIN).roleRouting.stage, 'orchestrate');
  assert.match(h.pool.calls.at(-1).prompt, new RegExp(`${run.id} was to continue session ${ordered} and answered in ${answered}, which does not hold`));
});

describe('a missing conversation of MAIN', () => {
  let questions = h => h.alerts.filter(alert => alert.reason === 'task_needs_decision').length;

  async function lostMain(options = {}) {
    let h = await started(['a'], options);
    h.sg.updateChatSession(h.runOf(MAIN).sessionChatId, 'original-session');
    h.closeChild('a');
    await h.tick();
    assert.equal(h.pool.calls.at(-1).session_id, 'original-session');
    await failedAttempt(h, 'No conversation found');
    await h.tick();
    await h.poll();
    return h;
  }

  it('asks the owner with options and starts one new conversation only on that answer', async () => {
    let h = await lostMain();
    let turns = h.turns().length;
    let row = h.row('T-1');
    assert.equal(row.status, 'Waiting for user');
    assert.match(row.notification, /Start a new MAIN conversation with the present state[^]*Do nothing yet/);
    assert.equal(questions(h), 1);

    for (let body of ['Please look again.', 'And hurry.']) {
      h.service.replyToCard({ cardId: MAIN, body }, HUMAN);
      h.clock.value += 3_600_000;
      await h.tick();
      await h.poll();
    }
    assert.equal(h.turns().length, turns, 'a normal reply resumes nothing');
    assert.match(h.row('T-1').notification, /Your reply is kept/);
    assert.equal(questions(h), 2, 'the question is repeated once');

    h.service.replyToCard({ cardId: MAIN, body: 'Start a new MAIN conversation with the present state.' }, HUMAN);
    await h.tick();
    await h.tick();
    assert.equal(h.turns().length, turns + 1);
    let call = h.pool.calls.at(-1);
    assert.equal(call.session_id, undefined);
    assert.match(call.prompt, /Please look again\.[^]*And hurry\.[^]*earlier one is missing[^]*Child card a "Part a": done/);
    assert.match(call.prompt + call.system_prompt, /Orchestration checkpoint/);
    assert.equal(h.sg.get('orchestrationMain').session.reason, 'missing_conversation');
  });

  const LABEL = 'Start a new MAIN conversation with the present state';

  async function writeOnRow(h, context) {
    h.editRow('T-1', { context });
    await h.settle();
    await h.tick();
    await h.settle();
  }

  it('takes from the tracker row only a line written after the question', async () => {
    let old = `${LABEL}\nDo nothing yet`;
    let h = await lostMain({ rows: [{ ...LAYOUT, context: old }], contextFields: ['context'] });
    let turns = h.turns().length;
    await writeOnRow(h, `${old}\nPlease look again.`);
    assert.equal(h.turns().length, turns, 'the old lines answer nothing');
    assert.ok(h.card().metadata.returns.some(item => item.detail?.includes('Please look again.')), 'the text is kept');
    await writeOnRow(h, `${old}\nPlease look again.\n${LABEL}`);
    assert.equal(h.turns().length, turns + 1);
    assert.equal(h.pool.calls.at(-1).session_id, undefined);
  });

  for (let [name, body, starts] of [
    ['the label alone', LABEL, true],
    ['the label in quotes with other words', `"${LABEL}".\nUse the other folder.`, true],
    ['a prefix that forbids it', `Do not do this: ${LABEL}`, false],
    ['a line that forbids it', `${LABEL}\nNo, do not start it.`, false],
    ['both labels', `${LABEL}\nDo nothing yet`, false],
  ]) {
    it(`${starts ? 'starts' : 'does not start'} on ${name}`, () => {
      assert.equal(choosesNewMain({ body }), starts);
      let relayed = `Tracker owner response on row 2 (revision 2): the row holds an answer.\ncontext: ${body}`;
      assert.equal(choosesNewMain({ relayed: true, body: relayed }), false, 'the row without new lines');
      let lines = body.split('\n').map(line => `- ${line}`).join('\n');
      assert.equal(choosesNewMain({ relayed: true, body: `${relayed}\n\n${NEW_LINES}${lines}\n\nThese cards wait.` }), starts);
    });
  }

  // The card that asks for the lost conversation: the card of the row, or an open part below it when that card is closed.
  const ASKING = {
    'the task card': async () => ({
      h: await lostMain({ rows: [{ ...LAYOUT, context: '' }], contextFields: ['context'] }),
      id: MAIN,
    }),
    async 'a part below a closed task card'() {
      let { h, id } = await PARENTS.earlier({
        rows: [{ ...LAYOUT, project: 'shop', context: '' }],
        contextFields: ['context'],
      });
      // The part ends without a decision until its stop is due for MAIN.
      let run = h.runOf(id);
      for (let hour = 0; hour < 30 && run.projectOrchestrator !== 'main'; hour++) {
        if (run.status === 'running') await h.finish(id, NOTHING);
        h.clock.value += HOUR;
        await h.tick();
        await h.service.reconcileWorkflowRecovery({ boardId: h.board.id });
        run = h.runOf(id);
      }
      assert.deepEqual([run.projectOrchestrator, run.status], ['main', 'running']);
      await fail(h, run, {
        error: 'No conversation found',
        resumeFailure: { provider: run.routing?.provider ?? 'codex', sessionId: 'original-session', evidence: 'missing_reported' },
      });
      await h.tick();
      await h.poll();
      assert.equal(h.card().columnId, 'done');
      return { h, id };
    },
  };
  for (let [place, lose] of Object.entries(ASKING)) {
    for (let earlier of [
      [],
      ['Do nothing yet'],
      ['What is this?', 'Do nothing yet'],
      ['What happened?', 'I do not understand this'],
      ['What is this?', 'Do nothing yet', 'Not sure.'],
    ]) {
      it(`judges each edit of the row alone and shows the question as long as it is open: ${place}, after ${earlier.length ? earlier.join(' / ') : 'no other line'}`, async () => {
        let { h, id } = await lose();
        assert.ok(h.card(id).metadata.orchestratorBlock?.missingSession);
        let answer = async text => {
          await writeOnRow(h, `${h.row('T-1').context}\n${text}`);
        };
        let turns = h.turns(id).length;
        for (let text of earlier) {
          await answer(text);
          let { status, notification } = h.row('T-1');
          assert.equal(status, 'Waiting for user');
          assert.match(notification, /Start a new MAIN conversation with the present state/, text);
          assert.equal(h.turns(id).length, turns);
        }
        await answer(LABEL);
        assert.equal(h.card(id).metadata.orchestratorBlock?.missingSession, undefined, 'an earlier line does not cancel the choice');
        assert.equal(h.turns(id).length, turns + 1);
        assert.equal(h.pool.calls.at(-1).session_id, undefined);
      });
    }
  }

  it('keeps a reply beside a finished answer, and one choice frees every task', async () => {
    let h = await lostMain();
    let other = 'tracker-t-2';
    fs.writeFileSync(h.file, JSON.stringify({
      rows: [...h.readRows(), { ...h.row('T-1'), ...THEME, claim: '', session: '', notification: '' }],
    }));
    await h.poll();
    await h.tick();
    h.service.replyToCard({ cardId: other, body: 'An earlier answer.', resolve: true }, HUMAN);
    await h.tick();
    let { orchestratorBlock } = h.card().metadata;
    let run = h.turns(other).at(-1);
    if (run.status === 'running') await h.finish(other, 'WAIT_FOR: a | its result\nWORKFLOW_RESULT: completed');
    h.patchCard(other, { orchestratorBlock });
    h.service.replyToCard({ cardId: other, body: REPLY }, HUMAN);
    assert.ok(h.card(other).metadata.returns.some(item => item.detail === REPLY), 'the reply is kept');
    await h.tick();
    await h.poll();
    let turns = h.turns(other).length;

    h.service.replyToCard({ cardId: MAIN, optionId: 'new_main_conversation' }, HUMAN);
    await h.tick();
    await h.finish(MAIN, 'Nothing more.\nWORKFLOW_RESULT: completed');
    for (let pass = 0; pass < 3; pass++) {
      await h.service.reconcileWorkflowRecovery({ boardId: h.board.id });
      await h.tick();
    }
    assert.equal(h.card(other).metadata.orchestratorBlock, undefined);
    assert.equal(h.turns(other).length, turns + 1);
    assert.match(h.pool.calls.at(-1).prompt, new RegExp(REPLY));
    assert.match(h.pool.calls.at(-1).prompt, /earlier one is missing/);
  });

  it('rests on "Do nothing yet"', async () => {
    let h = await lostMain();
    let turns = h.turns().length;
    h.service.replyToCard({ cardId: MAIN, optionId: 'wait' }, HUMAN);
    await h.tick();
    await h.poll();
    assert.equal(h.turns().length, turns);
    assert.equal(h.row('T-1').status, 'Waiting for user');
    assert.equal(questions(h), 1);
  });
});

describe('the decision of a recovery turn that a run limit stopped', () => {
  it('counts only when the answer was complete before the stop', () => {
    let response = 'RECOVERY_DECISION: {"runId":"earlier"}';
    let result = {
      response,
      exitCode: null,
      signal: 'SIGTERM',
      stopped: {
        reason: 'inactivity',
      },
    };
    assert.deepEqual(recoveryFinal(result, 'task'), {});
    assert.deepEqual(recoveryFinal({ ...result, answeredBeforeStop: true }, 'task'), { recoveryFinal: response });
    assert.deepEqual(recoveryFinal({ ...result, answeredBeforeStop: true, cancelled: true }, 'task'), {});
  });
});
