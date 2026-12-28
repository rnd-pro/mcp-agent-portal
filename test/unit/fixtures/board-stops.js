// The ways a card can stop, the cards above it, and the passes of the board loop until everything rests.
import assert from 'node:assert/strict';

import { hasActiveEscalation } from '../../../src/iso/workflow-board.js';
import {
  DAY, ENDED_PID, HOUR, HUMAN, MAIN, decide, harnesses, open, projectSplit, recoveringProject, splitIntoSteps, started,
} from './tracker-task-board.js';

export const NOTHING = 'Nothing more to do here.\nWORKFLOW_RESULT: completed';

// The card that stops, and the cards above it.
export const PARENTS = {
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
  // An earlier version closed the card of a project task at its split. The parts carry the task and rest as planned cards.
  async earlier(options = {}) {
    let { h } = await projectSplit(undefined, options);
    await h.finish(MAIN, 'Split.\nWORKFLOW_RESULT: needs_follow_up');
    await h.tick();
    h.patchCard(MAIN, { executionChildren: undefined, returns: [] }, { columnId: 'done' });
    h.patchCard('provision', { splitEntry: undefined });
    for (let id of ['routing', 'acceptance']) {
      h.patchCard(id, { splitEntry: undefined, dependencyBlock: undefined }, { columnId: 'backlog', lifecycle: 'idle' });
    }
    return { h, id: 'provision' };
  },
};
// The card between the one that stops and the top card.
export const BETWEEN = {
  nested: 'provision',
  deep: 'a',
};
export let hasMainCard = parent => ['main', 'deep', 'closed'].includes(parent);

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

export async function fail(h, run, end = {}) {
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, tasksOf(run, {
    status: 'error', error: 'Connection reset', completedAt: h.clock.value, sessionId: 'original-session', ...end,
  }));
}

// A card below MAIN fails in its orchestrator turn, the others in a worker: both levels of a diagnosis take part.
async function toWorker(h, id) {
  if (h.card(id).columnId !== 'backlog') await execute(h, id);
}

export async function execute(h, id) {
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

// The running turn of a card is interrupted once, and the turn that takes it over is running again.
export async function interrupt(h, id, end) {
  let first = h.runOf(id);
  await fail(h, first, end);
  for (let hour = 0; hour < 4; hour++) {
    h.clock.value += HOUR;
    await h.tick();
    let run = h.runOf(id);
    if (!run.diagnostic && run.id !== first.id && run.status === 'running') return;
    if (run.diagnostic && run.status === 'running') await h.finish(id, decide({ id: run.recoveryFor }, 'retry_same'));
  }
  assert.fail(`no turn takes over on ${id}`);
}

// The next turn of a card is interrupted once, whenever it starts, and repeated before the next recovery pass.
export function interruptNext(cardId, before, end) {
  let isDone = false;
  return async (h, run) => {
    if (isDone || run.cardId !== cardId || run.recoveryFor || before.has(run.id)) return false;
    isDone = true;
    await interrupt(h, cardId, end(h));
    await h.finish(cardId, NOTHING);
    return true;
  };
}

// The Portal starts again on the same state.
export async function reopen(h, parent) {
  await h.close();
  harnesses.splice(harnesses.indexOf(h), 1);
  let again = open({ dir: h.dir, projectBoard: !hasMainCard(parent) });
  again.clock.value = h.clock.value;
  return again;
}

/**
 * `prepare` brings the card to its last running turn, `stop` ends that turn, `answer` ends its recovery turns, `silent`
 * keeps a run without a sign of life, `hit` ends a turn in another way and returns true, `restarts` tells that a turn goes on after the cause, `reopens` that an answer allows another restart, and the question `names` it.
 */
export const CAUSES = {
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

export let allRuns = h => Object.values(h.sg.get('workflowRuns') ?? {});
export let asks = h => h.events(event => event.eventType === 'escalation' && event.sideEffects?.[0]?.kind === 'needs_human').length;
export let openQuestions = h => Object.values(h.sg.get('workflowCards'))
  .filter(card => card.metadata?.escalation?.kind === 'needs_human' && hasActiveEscalation(card));

// One pass of the board loop. Every turn that started ends without a new step, as its orchestrator knows none.
async function pass(h, { answer, hit }, silent) {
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
      if (await hit?.(h, run)) continue;
      if (run.recoveryFor) await answer(h, run);
      else await h.finish(run.cardId, NOTHING);
    }
    if (!turns.length && round > 1) return;
  }
  assert.fail('turns start without an end');
}

export async function rest(h, cause, silent) {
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
