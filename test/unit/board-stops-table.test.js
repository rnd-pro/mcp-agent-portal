// Every way a card can stop, below every kind of parent, with a reply of the owner at every moment. Whatever comes together:
// within a bounded time work goes on, or exactly one question names what the owner has to do. No reply stays unread, and
// no news starts two turns.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { hasActiveEscalation, isWakeDrivingReturn } from '../../src/iso/workflow-board.js';
import { unreadReplies } from '../../src/node/orchestration/card-replies.js';
import {
  DAY, ENDED_PID, HOUR, HUMAN, MAIN, closeTasks, decide, projectSplit, recoveringProject, started,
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
    return { h: await started(['a']), id: 'a' };
  },
};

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
  if (h.card(id).columnId === 'backlog') return;
  await h.finish(id, 'Build it.\nNEXT_STAGE: execute');
  await h.tick();
  assert.equal(h.runOf(id).roleRouting.stage, 'execute');
}

/**
 * `prepare` brings the card to its last running turn, `stop` ends that turn, `answer` ends its recovery turns, `silent`
 * keeps a run without a sign of life, and `restarts` tells that a turn goes on after the cause.
 */
const CAUSES = {
  'a missing decision': {
    stop: (h, id) => h.finish(id, NOTHING),
  },
  'a blocked recovery': {
    prepare: toWorker,
    stop: (h, id) => fail(h, h.runOf(id)),
    answer: (h, run) => h.finish(run.cardId, decide({ id: run.recoveryFor }, 'blocked')),
  },
  'a failed retry': {
    prepare: toWorker,
    stop: (h, id) => fail(h, h.runOf(id)),
    answer: (h, run) => (run.diagnostic ? h.finish(run.cardId, decide({ id: run.recoveryFor }, 'new_session')) : fail(h, run)),
  },
  'the restart limit': {
    prepare: (h, id) => h.patchCard(id, { orchestratorReturns: { count: 1, restartedAt: h.clock.value } }),
    stop: (h, id) => h.finish(id, NOTHING),
  },
  'a provider limit': {
    restarts: true,
    stop: (h, id) => fail(h, h.runOf(id), { error: 'Usage limit reached', providerLimit: { until: h.clock.value + 2 * HOUR } }),
  },
  'a deleted upstream': {
    restarts: true,
    async prepare(h) {
      h.readyCard('upstream', { projectId: 'shop', columnId: 'backlog' });
    },
    async stop(h, id) {
      await h.finish(id, 'WAIT_FOR: upstream | its result\nWORKFLOW_RESULT: completed');
      h.service.deleteWorkItem({ cardId: 'upstream' }, HUMAN);
    },
  },
  'an unconfirmed stop': {
    prepare(h, id) {
      let run = h.runOf(id);
      h.sg.merge(`workflowRuns/${run.id}`, {
        workerProcesses: [], routing: { ...run.routing, limits: { ...run.routing?.limits, hardSeconds: 60 } },
      }, 'test');
      let request = h.pool.proxy.requestFromChild;
      h.pool.proxy.requestFromChild = async (server, method, payload, timeout) => (
        ['finish_task', 'cancel_task'].includes(payload?.name)
          ? { content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'task_not_found', processes: [] } } }
          : request(server, method, payload, timeout));
      return run.id;
    },
    stop() {},
    silent: true,
  },
};

let allRuns = h => Object.values(h.sg.get('workflowRuns') ?? {});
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

// How many turns a cell costs: one for each piece of news of a card. `restarts` is the turn that goes on after the cause
// itself, and it reads a reply that came with it.
function expectedTurns({ parent, cause, when, id }) {
  let after = when.startsWith('after');
  let onStopped = when === 'after, on the stopped card';
  if (cause.silent) {
    let released = parent !== 'main' && (when === 'after' || (onStopped && parent === 'none'));
    if (parent === 'none') return { [MAIN]: Number(released) };
    if (parent === 'split') return { [MAIN]: released ? 2 : 0, [id]: Number(released) };
    return { [MAIN]: when === 'after' ? 2 : 1, [id]: 0 };
  }
  let restarts = Number(Boolean(cause.restarts));
  if (parent === 'none') return { [MAIN]: after ? restarts + 1 : Math.max(restarts, Number(when !== 'never')) };
  let own = after ? restarts + Number(onStopped) : Math.max(restarts, Number(when !== 'never'));
  return { [MAIN]: after ? 2 : 1, [id]: own };
}

function assertEnd(h, { silent, before, turns }) {
  let asked = openQuestions(h);
  assert.equal(asked.length, 1, `one question is open: ${asked.map(card => card.id)}`);
  assert.equal(h.row('T-1').status, 'Waiting for user');
  assert.match(asked[0].metadata.escalation.detail, /\S/);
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
    assert.equal(started.length, turns[card.id] ?? 0, `deciding turns of ${card.id}`);
  }
  let last = Math.max(...allRuns(h).filter(run => run.id !== silent).map(run => run.startedAt ?? 0));
  assert.ok(last < h.clock.value - 4 * DAY, 'no turn starts any more');
}

for (let [parent, open] of Object.entries(PARENTS)) {
  describe(`a card with ${{ none: 'no parent', split: 'a split parent', main: 'MAIN above it' }[parent]}`, () => {
    for (let [name, cause] of Object.entries(CAUSES)) {
      for (let when of ['never', 'before', 'during', 'after', 'after, on the stopped card']) {
        it(`${name}, reply ${when}`, async () => {
          let { h, id } = await open();
          let silent = cause.silent ? h.runOf(id).id : null;
          await cause.prepare?.(h, id);
          let before = new Set(allRuns(h).map(run => run.id));
          let reply = (cardId = id) => h.service.replyToCard({ cardId, body: REPLY }, HUMAN);
          if (when === 'before') reply();
          await cause.stop(h, id);
          if (when === 'during') reply();
          await rest(h, cause, silent);
          if (when.startsWith('after')) {
            reply(when === 'after' ? openQuestions(h)[0]?.id : id);
            await rest(h, cause, silent);
          }
          assertEnd(h, { silent, before, turns: expectedTurns({ parent, cause, when, id }) });
        });
      }
    }
  });
}
