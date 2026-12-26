// Every way a card can stop, below every kind of parent, with a reply of the owner at every moment. Whatever comes together:
// within a bounded time work goes on, or exactly one question names what the owner has to do. No reply stays unread, and
// no news starts two turns.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { hasActiveEscalation, isWakeDrivingReturn } from '../../src/iso/workflow-board.js';
import { unreadReplies } from '../../src/node/orchestration/card-replies.js';
import {
  AGENT, DAY, ENDED_PID, HOUR, HUMAN, MAIN, closeTasks, decide, harnesses, open, projectSplit, recoveringProject, splitIntoSteps, started,
} from './fixtures/tracker-task-board.js';

const REPLY = 'Use the other build folder.';
const NOTHING = 'Nothing more to do here.\nWORKFLOW_RESULT: completed';

afterEach(closeTasks);

// The card that stops, and the cards above it.
const PARENTS = {
  async none() {
    return { h: await recoveringProject(), id: MAIN };
  },
  async split() {
    let { h } = await projectSplit();
    await h.finish(MAIN, 'Split.\nWORKFLOW_RESULT: needs_follow_up');
    await h.tick();
    return { h, id: 'provision' };
  },
  async main() {
    return { h: await mainWithDependent(), id: 'a' };
  },
  async nested() {
    let { h } = await projectSplit();
    await h.finish(MAIN, 'Split.\nWORKFLOW_RESULT: needs_follow_up');
    await h.tick();
    await splitIntoSteps(h, 'provision', ['draft', 'build']);
    await h.finish('provision', 'Split.\nWORKFLOW_RESULT: needs_follow_up');
    await h.tick();
    return { h, id: 'draft' };
  },
  async deep() {
    let h = await mainWithDependent();
    h.patchCard('a', {}, { columnId: 'ready' });
    return splitPartOfMain(h);
  },
  // A backlog card is an idea: its split closes it, and the steps stay below MAIN.
  async closed() {
    return splitPartOfMain(await started(['a']));
  },
};
const TITLES = {
  none: 'no parent',
  split: 'a split parent',
  main: 'MAIN above it and a dependent beside it',
  nested: 'a split below another split above it',
  deep: 'a split below MAIN above it',
  closed: 'a closed card above it, below MAIN',
};
// The card between the one that stops and the top card.
const BETWEEN = {
  nested: 'provision',
  deep: 'a',
};
let hasMainCard = parent => ['main', 'deep', 'closed'].includes(parent);

async function splitPartOfMain(h) {
  await splitIntoSteps(h, 'a', ['draft', 'build']);
  await h.finish('a', 'Split.\nWORKFLOW_RESULT: needs_follow_up');
  await h.tick();
  return { h, id: 'draft' };
}

function mainWithDependent() {
  return started(['a', 'b'], {}, item => {
    item.service.linkDependency({ cardId: 'b', dependsOn: [{ cardId: 'a' }] }, HUMAN);
  });
}

let tasksOf = (run, end) => new Map([[run.taskIds[0], {
  id: run.taskIds[0], completedAt: null, events: [], ...end,
}]]);

async function fail(h, run, end = {}) {
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, tasksOf(run, {
    status: 'error', error: 'Connection reset', completedAt: h.clock.value, sessionId: 'original-session', ...end,
  }));
}

// A card below MAIN fails in its orchestrator turn, the others in a worker: both levels of a diagnosis take part.
async function toWorker(h, id) {
  if (h.card(id).columnId !== 'backlog') await execute(h, id);
}

async function execute(h, id) {
  if (h.card(id).columnId === 'backlog') h.patchCard(id, {}, { columnId: 'ready' });
  await h.finish(id, 'Build it.\nNEXT_STAGE: execute');
  await h.tick();
  assert.equal(h.runOf(id).roleRouting.stage, 'execute');
}

// Agent Pool cannot confirm the end of any process.
function refuseStops(h) {
  let request = h.pool.proxy.requestFromChild;
  h.pool.proxy.requestFromChild = async (server, method, payload, timeout) => (
    ['finish_task', 'cancel_task'].includes(payload?.name)
      ? { content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'task_not_found', processes: [] } } }
      : request(server, method, payload, timeout));
}

// The Portal starts again on the same state.
async function reopen(h, parent) {
  await h.close();
  harnesses.splice(harnesses.indexOf(h), 1);
  let again = open({ dir: h.dir, projectBoard: !hasMainCard(parent) });
  again.clock.value = h.clock.value;
  return again;
}

/**
 * `prepare` brings the card to its last running turn, `stop` ends that turn, `answer` ends its recovery turns, `silent`
 * keeps a run without a sign of life, `restarts` tells that a turn goes on after the cause, `reopens` that an answer allows another restart, and the question `names` it.
 */
const CAUSES = {
  'a missing decision': {
    stop: (h, id) => h.finish(id, NOTHING),
  },
  'a blocked recovery': {
    names: /Transcript was removed/,
    prepare: toWorker,
    stop: (h, id) => fail(h, h.runOf(id)),
    answer: (h, run) => h.finish(run.cardId, decide({ id: run.recoveryFor }, 'blocked')),
  },
  'a failed retry': {
    names: /Connection reset/,
    prepare: toWorker,
    stop: (h, id) => fail(h, h.runOf(id)),
    answer: (h, run) => (run.diagnostic ? h.finish(run.cardId, decide({ id: run.recoveryFor }, 'new_session')) : fail(h, run)),
  },
  'a repeated diagnosis': {
    names: /Connection reset/,
    prepare: toWorker,
    stop: (h, id) => fail(h, h.runOf(id)),
    async answer(h, run) {
      if (!run.diagnostic) return fail(h, run);
      let earlier = h.turns(run.cardId).filter(item => item.recoveryFor === run.recoveryFor && item.diagnostic).length;
      if (earlier > 2) return h.finish(run.cardId, decide({ id: run.recoveryFor }, 'new_session'));
      return h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, tasksOf(run, {
        sessionId: `diagnosis-${run.projectOrchestrator}`,
        ...(earlier === 1 ? { status: 'lost', pid: ENDED_PID }
          : { status: 'error', error: 'Usage limit', completedAt: h.clock.value, providerLimit: { until: h.clock.value + 60_000 } }),
      }), { drive: true });
    },
  },
  'a failure of the next turn': {
    byMain: true,
    stop: (h, id) => fail(h, h.runOf(id)),
    answer: (h, run) => (run.diagnostic ? h.finish(run.cardId, decide({ id: run.recoveryFor }, 'retry_same')) : fail(h, run)),
  },
  'an audit that did not end': {
    restarts: true,
    async prepare(h, id) {
      await execute(h, id);
      await h.finish(id, 'Built.\nWORKFLOW_RESULT: completed');
      await h.tick();
      await h.finish(id, 'Audit it.\nNEXT_STAGE: audit');
      await h.tick();
      assert.equal(h.runOf(id).roleRouting.stage, 'audit');
    },
    stop: (h, id) => fail(h, h.runOf(id)),
  },
  'the restart limit': {
    reopens: true,
    prepare: (h, id) => h.patchCard(id, { orchestratorReturns: { count: 1, restartedAt: h.clock.value } }),
    stop: (h, id) => h.finish(id, NOTHING),
  },
  'a provider limit': {
    restarts: true,
    stop: (h, id) => fail(h, h.runOf(id), { error: 'Usage limit reached', providerLimit: { until: h.clock.value + 2 * HOUR } }),
  },
  'a deleted upstream': {
    names: /"upstream", which no longer exists/,
    restarts: true,
    async prepare(h) {
      h.readyCard('upstream', { projectId: 'shop', columnId: 'backlog' });
    },
    async stop(h, id) {
      await h.finish(id, 'WAIT_FOR: upstream | its result\nWORKFLOW_RESULT: completed');
      h.service.deleteWorkItem({ cardId: 'upstream' }, HUMAN);
    },
  },
  'a failed decision about a deleted upstream': {
    restarts: true,
    async prepare(h, id) {
      h.readyCard('upstream', { projectId: 'shop', columnId: 'backlog' });
      await h.finish(id, 'WAIT_FOR: upstream | its result\nWORKFLOW_RESULT: completed');
      h.service.deleteWorkItem({ cardId: 'upstream' }, HUMAN);
      await h.tick();
      assert.equal(h.runOf(id).roleRouting.stage, 'orchestrate');
    },
    stop: (h, id) => fail(h, h.runOf(id)),
  },
  'an unconfirmed stop': {
    prepare(h, id) {
      let run = h.runOf(id);
      h.sg.merge(`workflowRuns/${run.id}`, {
        workerProcesses: [], routing: { ...run.routing, limits: { ...run.routing?.limits, hardSeconds: 60 } },
      }, 'test');
      refuseStops(h);
    },
    stop() {},
    reopened: refuseStops,
    silent: true,
  },
};

let allRuns = h => Object.values(h.sg.get('workflowRuns') ?? {});
let asks = h => h.events(event => event.eventType === 'escalation' && event.sideEffects?.[0]?.kind === 'needs_human').length;
let openQuestions = h => Object.values(h.sg.get('workflowCards'))
  .filter(card => card.metadata?.escalation?.kind === 'needs_human' && hasActiveEscalation(card));

// One pass of the board loop. Every turn that started ends without a new step, as its orchestrator knows none.
async function pass(h, { answer }, silent) {
  for (let round = 0; round < 12; round++) {
    let running = allRuns(h).filter(run => run.status === 'running');
    let tasks = new Map(running.flatMap(run => run.taskIds.map(id => [id, {
      id, status: 'running', events: [], ...(run.id === silent ? {} : { pid: ENDED_PID }),
    }])));
    await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, tasks, { drive: true });
    await h.service.reconcileWorkflowRecovery({ boardId: h.board.id });
    await h.service.reconcileWorkflowEscalations({ boardId: h.board.id });
    await h.service.drainWorkflowQueue(h.board.id, {});
    let turns = allRuns(h).filter(run => run.status === 'running' && run.id !== silent);
    for (let run of turns) {
      if (run.recoveryFor) await answer(h, run);
      else await h.finish(run.cardId, NOTHING);
    }
    if (!turns.length && round > 1) return;
  }
  assert.fail('turns start without an end');
}

async function rest(h, cause, silent) {
  for (let hour = 0; hour < 6; hour++) {
    h.clock.value += HOUR;
    await pass(h, cause, silent);
  }
  for (let day = 0; day < 6; day++) {
    h.clock.value += DAY;
    await pass(h, cause, silent);
  }
  await h.poll();
}

// How many turns a cell costs on the card that stopped and on the top card, there also of MAIN: one for each piece of
// news. `restarts` is the turn that goes on after the cause itself, and it reads a reply that came with it.
function expectedTurns({ parent, cause, when, id }) {
  let after = when.startsWith('after');
  let onStopped = when === 'after, on the stopped card';
  let isProject = !hasMainCard(parent);
  let between = BETWEEN[parent];
  if (cause.silent) {
    // Its question asks for a check that no turn can make. Only the reply on the card itself releases it.
    let belowMain = parent === 'main' || parent === 'closed';
    let released = !belowMain && (when === 'after' || (onStopped && parent === 'none'));
    if (parent === 'none') return { [MAIN]: { own: Number(released), main: Number(released) } };
    if (!belowMain) {
      // Both cards above read the held run and what came of it, as soon as their conversation is free.
      let above = released ? 2 : 0;
      return {
        [between ?? 'provision']: { own: between ? above : 0, main: 0 },
        [MAIN]: isProject ? { own: above, main: Number(released) } : { own: 0, main: above },
        [id]: { own: Number(released), main: 0 },
      };
    }
    return { [MAIN]: { own: 0, main: when === 'after' ? 2 : 1 } };
  }
  let restarts = Number(Boolean(cause.restarts));
  let read = Number(when.startsWith('before') || when === 'during');
  let own = after ? restarts + Number(onStopped || parent === 'none') : Math.max(restarts, read);
  if (parent === 'none') {
    // MAIN diagnosed the failure of an orchestrator itself, so another turn of it follows only new work.
    let main = cause.byMain ? Number(after || read) : after ? 2 : 1;
    return { [MAIN]: { own, main } };
  }
  if (parent === 'deep' && cause.reopens && when === 'after') {
    // The answer on the task allows one more restart. The card between reads that, and MAIN what came of it.
    return { [between]: { own: 2, main: 0 }, [MAIN]: { own: 0, main: 3 } };
  }
  let top = after ? 2 : 1;
  // The card between them reads each stop of its part.
  let middle = between ? { [between]: { own: after && own > restarts ? 2 : 1, main: 0 } } : {};
  return { ...middle, [MAIN]: { own: isProject ? top : 0, main: top }, [id]: { own, main: 0 } };
}

function assertEnd(h, { silent, before, turns, limit }) {
  let asked = openQuestions(h);
  assert.equal(asked.length, 1, `one question is open: ${asked.map(card => card.id)}`);
  assert.equal(h.row('T-1').status, 'Waiting for user');
  assert.match(asked[0].metadata.escalation.detail, /\S/);
  assert.ok(asks(h) <= limit, `no question is asked again: ${asks(h)}`);
  // Before its question about an unproven run is answered, no turn can read a reply on that card.
  let held = silent && h.sg.get(`workflowRuns/${silent}`).status === 'running' ? h.sg.get(`workflowRuns/${silent}`).cardId : null;
  for (let card of Object.values(h.sg.get('workflowCards'))) {
    let runs = h.turns(card.id);
    let open = (card.metadata?.returns ?? []).filter(item => isWakeDrivingReturn(item) && !item.eventId.startsWith('guard-'));
    if (card.id !== held) {
      assert.deepEqual(open.map(item => item.detail), [], `no news is left on ${card.id}`);
      assert.deepEqual(unreadReplies(card, runs).map(item => item.detail), [], `no reply is unread on ${card.id}`);
    }
    let started = runs.filter(run => !before.has(run.id) && !run.recoveryFor && run.roleRouting?.stage === 'orchestrate');
    let byMain = started.filter(run => run.projectOrchestrator === 'main').length;
    assert.deepEqual({ own: started.length - byMain, main: byMain }, turns[card.id] ?? { own: 0, main: 0 }, `turns that decide on ${card.id}`);
  }
  let last = Math.max(...allRuns(h).filter(run => run.id !== silent).map(run => run.startedAt ?? 0));
  assert.ok(last < h.clock.value - 4 * DAY, 'no turn starts any more');
}

for (let [parent, start] of Object.entries(PARENTS)) {
  describe(`a card with ${TITLES[parent]}`, () => {
    for (let [name, cause] of Object.entries(CAUSES)) {
      for (let when of ['never', 'before', 'before, over a restart', 'during', 'after', 'after, on the stopped card']) {
        it(`${name}, reply ${when}`, async () => {
          let { h, id } = await start();
          let silent = cause.silent ? h.runOf(id).id : null;
          await cause.prepare?.(h, id);
          let before = new Set(allRuns(h).map(run => run.id));
          let reply = (cardId = id) => h.service.replyToCard({ cardId, body: REPLY }, HUMAN);
          if (when.startsWith('before')) reply();
          await cause.stop(h, id);
          if (when.endsWith('over a restart')) {
            h = await reopen(h, parent);
            cause.reopened?.(h);
          }
          if (when === 'during') reply();
          await rest(h, cause, silent);
          if (when.startsWith('after')) {
            reply(when === 'after' ? openQuestions(h)[0]?.id : id);
            await rest(h, cause, silent);
          }
          assertEnd(h, { silent, before, turns: expectedTurns({ parent, cause, when, id }), limit: when.startsWith('after') ? 2 : 1 });
          if (cause.names && when === 'never') assert.match(openQuestions(h)[0].metadata.escalation.detail, cause.names);
          // The question names the card that stopped, also from two levels above it.
          if (id === 'draft') assert.match(openQuestions(h)[0].metadata.escalation.detail, /"Step draft"( below it stopped:|:| was) \S/);
        });
      }
    }
  });
}

// What a person does with a card holds until a person starts the card again: no question, no turn, no order of an agent.
describe('a card that a person stopped', () => {
  const MOMENTS = {
    async 'while it works'() {},
    async 'during its recovery'(h, id) {
      await fail(h, h.runOf(id));
      assert.equal(h.card(id).metadata.runRecovery.phase, 'diagnose');
    },
    async 'after it stopped by itself'(h, id) {
      await h.finish(id, NOTHING);
      await rest(h, cause, null);
      assert.ok(h.card(id).metadata.orchestratorBlock);
    },
  };
  let cause = CAUSES['a blocked recovery'];
  let control = (h, id, action) => h.service.controlWorkItem({ cardId: id, action, reason: 'Not now.' }, HUMAN);
  let turnsOf = (h, id) => h.turns(id).filter(run => run.status !== 'recovery_detected').length;

  for (let [parent, start] of Object.entries(PARENTS)) {
    for (let action of ['stop', 'cancel', 'pause']) {
      for (let [moment, arrive] of Object.entries(MOMENTS)) {
        it(`${action} ${moment}, parent: ${parent}`, async () => {
          let { h, id } = await start();
          await arrive(h, id);
          await control(h, id, action);
          h = await reopen(h, parent);
          let turns = turnsOf(h, id);
          await rest(h, cause, null);
          h.service.replyToCard({ cardId: id, body: 'Go on.' }, AGENT);
          await h.service.requestTransition({ cardId: id, toColumnId: 'ready', reason: 'Go on.' }, AGENT);
          await rest(h, cause, null);
          assert.equal(turnsOf(h, id), turns, 'nothing starts the card again');
          let asked = openQuestions(h).map(card => card.id);
          // A pause leaves an open question as it is.
          if (action !== 'pause' || moment !== 'after it stopped by itself') assert.ok(!asked.includes(id), 'the stop is no question');
          assert.ok(asked.length <= 1);
          if (action !== 'pause') {
            // The card above reads the stop once. Without one, the row says who stopped the task.
            assert.equal(asked.length, Number(parent !== 'none'));
            if (parent === 'none') assert.match(h.row('T-1').stage, /The owner (stopped|cancelled) this card/);
            assert.notEqual(h.row('T-1').status, parent === 'none' ? 'Waiting for user' : 'In progress');
          }
          if (action === 'pause') h.service.resumeWorkItem({ cardId: id, reason: 'Not now.' }, HUMAN);
          h.service.replyToCard({ cardId: id, body: REPLY }, HUMAN);
          await rest(h, cause, null);
          assert.ok(turnsOf(h, id) > turns, 'the reply of a person starts it');
          assert.deepEqual(unreadReplies(h.card(id), h.turns(id)), []);
          assert.equal(openQuestions(h).length, 1);
        });
      }
    }
  }
});

// Two parts of MAIN stop one after the other. One orchestrator session works on both, so the second ends its turn later.
describe('two parts that stop', () => {
  for (let name of ['a missing decision', 'a failed retry', 'a failure of the next turn', 'a provider limit', 'a deleted upstream']) {
    for (let when of ['never', 'before', 'during', 'after']) {
      it(`${name}, reply ${when}`, async () => {
        let cause = CAUSES[name];
        let h = await started(['a', 'b']);
        await cause.prepare?.(h, 'a');
        if (when === 'before') h.service.replyToCard({ cardId: 'a', body: REPLY }, HUMAN);
        await cause.stop(h, 'a');
        if (when === 'during') h.service.replyToCard({ cardId: 'a', body: REPLY }, HUMAN);
        await rest(h, cause, null);
        let asked = openQuestions(h);
        assert.deepEqual(asked.map(card => card.id), [MAIN]);
        assert.match(asked[0].metadata.escalation.detail, /Part a.*Part b/s);
        let turns = h.turns(MAIN).length;
        assert.ok(turns <= 4, `MAIN reads each stop once: ${turns} turns`);
        if (when === 'after') {
          h.service.replyToCard({ cardId: MAIN, body: REPLY }, HUMAN);
          await rest(h, cause, null);
          assert.equal(h.turns(MAIN).length, turns + 1);
          assert.equal(openQuestions(h).length, 1);
        }
        for (let id of [MAIN, 'a', 'b']) assert.deepEqual(unreadReplies(h.card(id), h.turns(id)), []);
      });
    }
  }
});

describe('a cancelled task', () => {
  it('ends the work below it on the same path, asks nothing and keeps its files', async () => {
    let h = await started(['a', 'b'], {}, item => {
      item.service.linkDependency({ cardId: 'b', dependsOn: [{ cardId: 'a' }] }, HUMAN);
    });
    let run = h.runOf('a');
    let cwd = h.sg.get('projects/shop').path;
    fs.writeFileSync(path.join(cwd, 'draft.txt'), 'kept');
    let result = await h.service.retireWorkItem({ cardId: MAIN, reason: 'Not needed any more.' }, HUMAN);
    assert.equal(result.ok, true, JSON.stringify(result));
    let turns = allRuns(h).length;
    await rest(h, CAUSES['a blocked recovery'], null);
    assert.equal(h.sg.get(`workflowRuns/${run.id}`).status, 'cancelled');
    assert.equal(allRuns(h).length, turns);
    assert.equal(asks(h), 0);
    for (let id of [MAIN, 'a', 'b']) {
      assert.equal(h.card(id).columnId, 'rejected', id);
      assert.equal(h.card(id).metadata.orchestratorBlock, undefined, id);
    }
    assert.equal(fs.readFileSync(path.join(cwd, 'draft.txt'), 'utf8'), 'kept');
  });

  it('takes its open question and its stopped part along', async () => {
    let h = await started(['a']);
    await h.service.controlWorkItem({ cardId: 'a', action: 'stop', reason: 'Not now.' }, HUMAN);
    await rest(h, CAUSES['a blocked recovery'], null);
    assert.deepEqual(openQuestions(h).map(card => card.id), [MAIN]);
    let asked = asks(h);
    await h.service.retireWorkItem({ cardId: MAIN, reason: 'Not needed any more.' }, HUMAN);
    await rest(h, CAUSES['a blocked recovery'], null);
    assert.deepEqual(openQuestions(h), []);
    assert.equal(asks(h), asked);
    assert.equal(h.card('a').columnId, 'rejected');
  });

  it('asks nothing about a part that stopped before an agent closed the task', async () => {
    let h = await started(['a']);
    await h.finish('a', NOTHING);
    h.closeChild(MAIN);
    let turns = allRuns(h).length;
    await rest(h, CAUSES['a blocked recovery'], null);
    assert.equal(asks(h), 0);
    assert.equal(allRuns(h).length, turns);
  });
});
