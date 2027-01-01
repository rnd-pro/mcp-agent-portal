// A terminal status on the row ends the card of the task with every card below it, and a card whose run is paused does
// not show as working.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { ROOT, set } from './fixtures/tracker-handoff.js';
import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
import { runPauseState } from '../../src/iso/workflow-card-facts.js';
import { OWNER_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';

const AGENT = { principal: agentPrincipal({ slug: 'orchestrator' }) };
const HUMAN = { principal: humanPrincipal({ label: 'owner' }) };
const OPEN = ['suspended', 'suspending', 'guarded', 'publish', 'deep'];
const RUN_ENDS = ['completed', 'error', 'failed', 'cancelled', 'stopped'];
let { pid: ENDED_PID } = spawnSync(process.execPath, ['-e', '']);

let harnesses = [];

afterEach(async () => {
  for (let harness of harnesses.splice(0)) {
    await harness.close();
    harness.remove();
  }
});

function change(harness, id, patch, metadata = {}) {
  let card = harness.service.getCard(id);
  set(harness, `workflowCards/${id}`, {
    ...card,
    ...patch,
    metadata: {
      ...card.metadata,
      ...metadata,
    },
  });
}

async function split(harness, cardId, ids) {
  let result = await harness.service.decomposeWorkItem({
    cardId,
    childColumnId: 'ready',
    childItems: ids.map(id => ({
      id,
      title: `Part ${id}`,
      projectId: 'shop',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
    })),
  }, AGENT);
  assert.notEqual(result.ok, false, JSON.stringify(result));
}

function pause(harness, cardId) {
  return harness.service.controlWorkItem({
    cardId,
    action: 'pause',
    reason: OWNER_PAUSE_REASON,
  }, HUMAN);
}

// One round of the board loop. Agent Pool reports nothing new unless `tasks` say so.
async function pass(harness, tasks = new Map()) {
  let scope = { boardId: harness.board.id };
  await harness.service.reconcileWorkflowRuntimeTasks(scope, tasks, { drive: true });
  await harness.service.reconcileWorkflowRecovery(scope);
  await harness.service.reconcileWorkflowEscalations(scope);
  await harness.service.drainWorkflowQueue(harness.board.id, {});
}

// A task whose parts are paused at a checkpoint, paused before one, stopped by a guard and ready for delivery.
async function tree() {
  let harness = createTrackerHarness({
    rows: [
      {
        id: 'T-1',
        title: 'Write the page',
        description: 'One page.',
      },
    ],
    stageField: 'stage',
    autoStatuses: ['ready', 'new'],
  });
  harnesses.push(harness);
  useMainCoordinator(harness, 'shop');
  await harness.poll();
  await split(harness, ROOT, ['suspended', 'suspending', 'guarded', 'publish']);
  await harness.finish(ROOT, 'WAIT_FOR: suspended, suspending | the parts\nWORKFLOW_RESULT: completed');
  await harness.service.reconcileWorkflowEscalations({ boardId: harness.board.id });
  await harness.service.drainWorkflowQueue(harness.board.id, {});
  await split(harness, 'publish', ['deep']);
  await pause(harness, 'suspended');
  await harness.suspend('suspended');
  await harness.service.drainWorkflowQueue(harness.board.id, {});
  await pause(harness, 'suspending');
  assert.deepEqual(['suspended', 'suspending'].map(id => runPauseState(harness.runOf(id))), ['suspended', 'suspending']);
  harness.sg.commit(Object.entries(harness.sg.get('workflowQueueEntries') ?? {})
    .filter(([, entry]) => ['guarded', 'publish', 'deep'].includes(entry.cardId))
    .map(([id]) => ({
      op: 'delete',
      path: `workflowQueueEntries/${id}`,
    })), 'test');
  let orchestratorBlock = {
    cause: 'no_progress',
    at: 1,
    detail: 'Nothing starts it again.',
  };
  change(harness, 'guarded', { lifecycle: 'idle' }, { orchestratorBlock });
  change(harness, 'deep', { lifecycle: 'idle' }, { orchestratorBlock });
  change(harness, 'publish', {
    columnId: 'commit-publish',
    lifecycle: 'idle',
  }, { orchestratorBlock });
  return harness;
}

function assertEnded(harness) {
  let left = OPEN.flatMap(id => {
    let card = harness.service.getCard(id);
    return [
      ...(card.columnId === 'rejected' ? [] : [`${id}: in ${card.columnId}`]),
      ...(card.lifecycle === 'idle' ? [] : [`${id}: ${card.lifecycle}`]),
      ...card.blockers.map(blocker => `${id}: ${blocker}`),
      ...harness.service.getRunsForCard(id).filter(run => !run.id.startsWith('recovery-') && !RUN_ENDS.includes(run.status))
        .map(run => `${id}: run ${run.status}`),
    ];
  });
  assert.deepEqual(left, []);
}

function refuseStops(harness, processes) {
  let { requestFromChild } = harness.pool.proxy;
  harness.pool.proxy.requestFromChild = async (server, method, payload, timeout) => {
    if (payload?.name !== 'cancel_task') return requestFromChild(server, method, payload, timeout);
    let stop = {
      ended: false,
      reason: 'the process did not exit within the wait',
      processes,
    };
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(stop),
        },
      ],
      structuredContent: { stop },
    };
  };
}

describe('a terminal status on the row', () => {
  for (let status of ['Rejected', 'Done']) {
    it(`${status} ends every part, paused or stopped, and keeps the history`, async () => {
      let harness = await tree();
      let ended = [];
      let { requestFromChild } = harness.pool.proxy;
      harness.pool.proxy.requestFromChild = (server, method, payload, timeout) => {
        if (payload?.name === 'cancel_task') ended.push(payload.arguments.task_id);
        return requestFromChild(server, method, payload, timeout);
      };
      let runs = OPEN.map(id => harness.service.getRunsForCard(id).map(run => run.id));
      harness.editRow('T-1', { status });
      await harness.poll();
      await pass(harness);
      assertEnded(harness);
      assert.ok(harness.runOf('suspending').taskIds.every(id => ended.includes(id)), 'Agent Pool ends the worker');
      assert.deepEqual(OPEN.map(id => harness.service.getRunsForCard(id).map(run => run.id)), runs);
      let calls = harness.pool.calls.length;
      await harness.service.controlWorkflowBoard({ action: 'resume' }, HUMAN);
      await pass(harness);
      assertEnded(harness);
      assert.equal(harness.pool.calls.length, calls, 'nothing below starts again');
    });
  }

  it('is over when a start status follows: the task runs again and its parts stay closed', async () => {
    let harness = await tree();
    harness.editRow('T-1', { status: 'Paused' });
    await harness.poll();
    harness.editRow('T-1', { status: 'Rejected' });
    await harness.poll();
    await pass(harness);
    assertEnded(harness);
    assert.deepEqual(harness.service.getCard(ROOT).blockers, []);
    let runs = harness.service.getRunsForCard(ROOT).length;
    harness.editRow('T-1', { status: 'New' });
    await harness.poll();
    await pass(harness);
    assert.equal(harness.service.getCard(ROOT).columnId, 'ready');
    assert.equal(harness.service.getRunsForCard(ROOT).length, runs + 1);
    assertEnded(harness);
  });

  it('records the stop of a paused part that cannot be proven', async () => {
    let harness = await tree();
    refuseStops(harness, [
      {
        pid: process.pid,
        startedAt: null,
        name: null,
        state: 'alive',
      },
    ]);
    harness.editRow('T-1', { status: 'Rejected' });
    await harness.poll();
    await pass(harness);
    let run = harness.runOf('suspending');
    assert.deepEqual([run.status, run.stopRequest?.state], ['running', 'unconfirmed']);
    let card = harness.service.getCard('suspending');
    assert.equal(card.columnId, 'rejected');
    assert.match(card.blockers.join(' '), /Stop requested, not confirmed/);
    assert.ok(!card.blockers.includes(OWNER_PAUSE_REASON));
  });

  it('ends the paused parts that an earlier version left on closed cards, and a resume starts none', async () => {
    let harness = await tree();
    for (let id of ['suspended', 'suspending']) {
      change(harness, id, {
        columnId: 'rejected',
        lifecycle: 'running',
      });
    }
    change(harness, ROOT, { columnId: 'rejected' }, {
      resolution: {
        status: 'cancelled',
        at: harness.clock.value,
        byPerson: true,
      },
    });
    let runsOf = id => harness.service.getRunsForCard(id).filter(run => !run.id.startsWith('recovery-')).length;
    let runs = [runsOf('suspended'), runsOf('suspending')];
    harness.service.resumeWorkItem({
      cardId: 'suspended',
      reason: OWNER_PAUSE_REASON,
    }, HUMAN);
    assert.equal(harness.runOf('suspended').status, 'paused');
    await harness.suspend('suspending');
    await pass(harness);
    await pass(harness);
    for (let id of ['suspended', 'suspending']) {
      assert.equal(harness.runOf(id).status, 'stopped', id);
      let { lifecycle, blockers } = harness.service.getCard(id);
      assert.deepEqual([lifecycle, blockers], ['idle', []], id);
    }
    assert.deepEqual([runsOf('suspended'), runsOf('suspending')], runs);
  });

  for (let state of ['done', 'failed']) {
    it(`ends the parts below a card that an agent closed after the queue settled the task as ${state}`, async () => {
      let harness = await tree();
      await harness.service.retireWorkItem({
        cardId: ROOT,
        reason: 'Not needed.',
      }, AGENT);
      let folder = path.join(harness.dir, 'queue');
      let file = fs.readdirSync(folder).map(name => path.join(folder, name))
        .find(name => name.endsWith('.json') && JSON.parse(fs.readFileSync(name, 'utf8')).tasks?.['T-1']);
      let journal = JSON.parse(fs.readFileSync(file, 'utf8'));
      journal.tasks['T-1'].state = state;
      fs.writeFileSync(file, JSON.stringify(journal));
      harness.editRow('T-1', {
        claim: '',
        status: 'Rejected',
      });
      await harness.poll();
      await pass(harness);
      assertEnded(harness);
    });
  }
});

describe('a card whose run is paused', () => {
  async function running() {
    let harness = createBoardHarness();
    harnesses.push(harness);
    harness.service.updateWorkflowBoard({
      patch: { mode: 'autonomous' },
      actor: 'test',
      reason: 'test',
    });
    harness.readyCard('work');
    if (!harness.runOf('work')) await harness.service.orchestrateWorkItem({
      cardId: 'work',
      force: true,
    });
    change(harness, 'work', { lifecycle: 'running' });
    return harness;
  }

  let latest = harness => harness.service.getRunsForCard('work').findLast(run => !run.id.startsWith('recovery-'));
  let lifecycleOf = harness => harness.service.getCard('work').lifecycle;
  let lostTasks = (harness, run) => new Map(run.taskIds.map(id => [id, {
    id,
    status: 'lost',
    pid: ENDED_PID,
    completedAt: harness.clock.value,
    continuity: {
      outcome: 'lost',
    },
  }]));

  it('works no more once the run has stopped, and the same run goes on after the pause', async () => {
    let harness = await running();
    let run = latest(harness);
    await pause(harness, 'work');
    await harness.suspend('work');
    assert.equal(lifecycleOf(harness), 'idle');
    let calls = harness.pool.calls.length;
    await pass(harness);
    assert.deepEqual([latest(harness).id, latest(harness).status, harness.pool.calls.length], [run.id, 'paused', calls]);
    let resumed = harness.service.resumeWorkItem({
      cardId: 'work',
      reason: OWNER_PAUSE_REASON,
    }, HUMAN);
    assert.deepEqual(resumed.resumedRunIds, [run.id]);
    assert.deepEqual([latest(harness).status, lifecycleOf(harness)], ['running', 'running']);
    await harness.suspend('work');
    await pass(harness);
    assert.notEqual(latest(harness).id, run.id, 'the stage continues');
    assert.deepEqual([latest(harness).status, lifecycleOf(harness)], ['running', 'running']);
  });

  for (let [name, tasksOf] of [
    ['was lost over a restart', lostTasks],
    ['left no task record', () => new Map()],
  ]) {
    it(`does not work when the worker ${name}`, async () => {
      let harness = await running();
      let run = latest(harness);
      await pause(harness, 'work');
      set(harness, `workflowRuns/${run.id}`, {
        ...latest(harness),
        workerProcesses: [
          {
            pid: ENDED_PID,
            startedAt: null,
            name: null,
            state: 'alive',
          },
        ],
      });
      let calls = harness.pool.calls.length;
      await pass(harness, tasksOf(harness, run));
      assert.deepEqual([lifecycleOf(harness), runPauseState(latest(harness))], ['idle', 'paused']);
      assert.equal(harness.pool.calls.length, calls);
      harness.service.resumeWorkItem({
        cardId: 'work',
        reason: OWNER_PAUSE_REASON,
      }, HUMAN);
      assert.deepEqual([latest(harness).id, latest(harness).status, lifecycleOf(harness)], [run.id, 'running', 'running']);
      await pass(harness, lostTasks(harness, run));
      await pass(harness);
      assert.notEqual(latest(harness).id, run.id, 'the work goes on');
    });
  }

  it('does not work when nothing is known of its worker, and the run is kept', async () => {
    let harness = await running();
    let run = latest(harness);
    await pause(harness, 'work');
    await pass(harness);
    assert.equal(lifecycleOf(harness), 'idle');
    assert.deepEqual([latest(harness).id, latest(harness).status, latest(harness).suspension.settledAt], [run.id, 'paused', undefined]);
  });

  it('is still shown as working while its worker runs to the checkpoint', async () => {
    let harness = await running();
    await pause(harness, 'work');
    await pass(harness, new Map(latest(harness).taskIds.map(id => [id, {
      id,
      status: 'running',
      pid: process.pid,
    }])));
    assert.deepEqual([lifecycleOf(harness), runPauseState(latest(harness))], ['running', 'suspending']);
  });

  for (let [name, prepare] of [
    ['paused at its checkpoint', run => ({
      ...run,
      status: 'paused',
      suspension: {
        requestedAt: 1,
        reachedAt: 2,
        taskIds: run.taskIds,
      },
    })],
    ['ended without the card', run => ({
      ...run,
      status: 'stopped',
      completedAt: null,
    })],
    ['gone', () => null],
  ]) {
    it(`is corrected after an update when its run is ${name} and a recovery record is the newest`, async () => {
      let harness = await running();
      harness.service.updateWorkflowBoard({
        patch: { mode: 'manual' },
        actor: 'test',
        reason: 'test',
      });
      let run = latest(harness);
      let recovery = {
        id: 'recovery-work',
        boardId: harness.board.id,
        cardId: 'work',
        status: 'recovery_detected',
        taskIds: run.taskIds,
        startedAt: harness.clock.value,
        updatedAt: harness.clock.value,
      };
      let stored = prepare(run);
      harness.sg.commit([
        {
          op: 'set',
          path: `workflowRuns/${recovery.id}`,
          value: recovery,
        },
        stored ? {
          op: 'set',
          path: `workflowRuns/${run.id}`,
          value: stored,
        } : {
          op: 'delete',
          path: `workflowRuns/${run.id}`,
        },
      ], 'test');
      let calls = harness.pool.calls.length;
      let { metadata, columnId } = harness.service.getCard('work');
      await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map(), { drive: true });
      let card = harness.service.getCard('work');
      assert.equal(card.lifecycle, 'idle');
      assert.deepEqual([card.metadata, card.columnId], [metadata, columnId]);
      assert.equal(harness.pool.calls.length, calls);
      if (stored) assert.equal(latest(harness).status, stored.status);
    });
  }
});
