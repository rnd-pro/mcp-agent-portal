// How the recovery of a failed run ends when something else happens meanwhile: a reply, a restart of the server, a move
// or a cancel. News is read in one normal turn with the facts of the recovery, and its decision replaces the pending one.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AGENT, ENDED_PID, HUMAN, MAIN, closeTasks, decide, failedAttempt, projectSplit, recoveringProject, started,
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

  it('names who acts after a cancel, and rests idle', async () => {
    let h = await approved();
    await h.service.controlWorkItem({ cardId: MAIN, action: 'cancel', reason: 'Owner control' }, HUMAN);
    let { lifecycle, metadata } = h.card();
    assert.equal(lifecycle, 'idle');
    assert.equal(metadata.orchestratorBlock.actor, 'Project orchestrator');
    assert.ok(metadata.orchestratorBlock.nextAction);
    assert.equal(h.service.cardWaiting(MAIN).actor, 'Project orchestrator');
  });
});

it('waits for a provider limit that is reported after the run was judged, without a turn', async () => {
  let h = await recoveringProject();
  await h.finish(MAIN, 'Build.\nNEXT_STAGE: execute');
  await h.tick();
  let worker = h.runOf(MAIN);
  await failedAttempt(h, 'Stream closed', false, false);
  assert.equal(h.card().metadata.runRecovery.phase, 'diagnose');
  let until = h.clock.value + 3 * 3_600_000;
  h.sg.set(`tasks/${worker.taskIds[0]}`, { id: worker.taskIds[0], status: 'error', providerLimit: { until } });
  let turns = h.turns().length;
  for (let hour = 0; hour < 2; hour++) {
    await h.tick();
    h.clock.value += 3_600_000;
  }
  await h.tick();
  await h.poll();
  assert.equal(h.turns().length, turns);
  assert.match(h.row('T-1').notification, /limit/i);
  assert.equal(h.card().metadata.orchestratorBlock, undefined);
  h.clock.value = until + 60_000;
  await h.tick();
  assert.equal(h.turns().length, turns + 1);
  assert.deepEqual([h.runOf(MAIN).diagnostic, h.runOf(MAIN).recoveryFor], [false, null]);
  assert.match(h.pool.calls.at(-1).prompt, /A provider limit ended the run/);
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

  async function lostMain() {
    let h = await started(['a']);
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

  it('understands the answer the tracker relays', async () => {
    let h = await lostMain();
    let turns = h.turns().length;
    h.service.replyToCard({
      cardId: MAIN,
      body: 'Tracker owner response on row 2 (revision 2): the row holds an answer.\ncontext: Do nothing yet\nStart a new MAIN conversation with the present state\n\nNew since the question was shown:\n- Start a new MAIN conversation with the present state',
    }, HUMAN);
    await h.tick();
    assert.equal(h.turns().length, turns + 1);
    assert.equal(h.pool.calls.at(-1).session_id, undefined);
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
