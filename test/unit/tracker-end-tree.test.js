// A terminal status on the row ends the card of the task with every card below it, and a card whose run is paused does
// not show as working.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { ROOT, set } from './fixtures/tracker-handoff.js';
import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
import { readProcessIdentity } from '../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { OWNER_PAUSE_REASON, resumeTree } from '../../src/node/orchestration/card-pause.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { readFinishTimes } from '../../src/node/workspace-lifecycle/finished-cards.js';
import { pruneToolResults } from '../../src/node/workspace-lifecycle/stored-results.js';
import { effectiveStatus, isCardActive } from '../../web/panels/WorkflowBoard/workflow-card-telemetry.js';

const AGENT = { principal: agentPrincipal({ slug: 'orchestrator' }) };
const HUMAN = { principal: humanPrincipal({ label: 'owner' }) };
const OPEN = ['suspended', 'suspending', 'guarded', 'publish', 'deep'];
const DAY_MS = 24 * 60 * 60 * 1000;
// An invented start of a worker that is not running.
const RECORDED_AT = 1_700_000_000_000;
const RUN_ENDS = ['completed', 'error', 'failed', 'cancelled', 'stopped'];
let { pid: ENDED_PID } = spawnSync(process.execPath, ['-e', '']);

let harnesses = [];
let groups = [];

afterEach(async () => {
  for (let { pid, kill } of groups.splice(0)) {
    try {
      kill(pid);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  for (let harness of harnesses.splice(0)) {
    await harness.close();
    harness.remove();
  }
});

function labelOf(harness, id) {
  let card = {
    ...harness.service.getCard(id),
    runs: harness.service.getRunsForCard(id),
  };
  return [card.lifecycle, effectiveStatus(card), isCardActive(card)];
}

// A live process with its recorded identity; `isLeader` gives it a process group of its own, with a child in it.
async function startWorker({ isLeader = false } = {}) {
  let script = isLeader ? "require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).once('spawn', () => process.stdout.write('x')); setInterval(() => {}, 1000)"
    : "process.stdout.write('x'); setInterval(() => {}, 1000)";
  let worker = spawn(process.execPath, ['-e', script], {
    detached: isLeader,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  groups.push({
    pid: worker.pid,
    kill: pid => process.kill(isLeader ? -pid : pid, 'SIGKILL'),
  });
  await once(worker.stdout, 'data');
  let { pid, startedAt, name } = readProcessIdentity(worker.pid);
  return {
    worker,
    identity: {
      pid,
      startedAt,
      name,
      state: 'alive',
    },
  };
}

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
  assert.deepEqual(['suspended', 'suspending'].map(id => labelOf(harness, id)[1]), ['suspended', 'suspending']);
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

  // An old file of the card's tools, and whether the daily cleanup keeps it.
  async function toolFile(harness, id) {
    let folder = harness.service.resultsFolderOf(id);
    let file = path.join(folder.dir, 'tools', 'old.txt');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
    return {
      finishedAt: async () => {
        let times = await readFinishTimes(harness.sg, () => harness.clock.value);
        assert.equal(harness.service.resultsFolderOf(id).finishedAt(path.basename(folder.dir)), times(id));
        return times(id);
      },
      async isKept(now) {
        await pruneToolResults(harness.service.resultsFolderOf(id), now);
        return fs.existsSync(file);
      },
    };
  }

  it('starts the retention period of a paused part, and not earlier', async () => {
    let harness = await tree();
    let tools = await toolFile(harness, 'suspended');
    change(harness, 'suspended', {}, { enteredColumnAt: 1 });
    assert.equal(await tools.finishedAt(), null);
    harness.clock.value += 40 * DAY_MS;
    let endedAt = harness.clock.value;
    harness.editRow('T-1', { status: 'Rejected' });
    await harness.poll();
    await pass(harness);
    assert.ok(await tools.finishedAt() >= endedAt);
    harness.clock.value += 29 * DAY_MS;
    assert.equal(await tools.isKept(harness.clock.value), true);
    harness.clock.value += 2 * DAY_MS;
    assert.equal(await tools.isKept(harness.clock.value), false);
  });

  for (let status of ['Rejected', 'Done']) {
    it(`${status} starts the retention period of a part that was closed long before, when a pause held the task`, async () => {
      let harness = await tree();
      let tools = await toolFile(harness, 'deep');
      change(harness, 'deep', {
        columnId: 'done',
        lifecycle: 'idle',
      }, {
        enteredColumn: 'done',
        enteredColumnAt: harness.clock.value,
      });
      harness.editRow('T-1', { status: 'Paused' });
      await harness.poll();
      harness.clock.value += 60 * DAY_MS;
      assert.equal(await tools.isKept(harness.clock.value), true);
      harness.editRow('T-1', { status });
      await harness.poll();
      await pass(harness);
      harness.clock.value += 29 * DAY_MS;
      assert.equal(await tools.isKept(harness.clock.value), true);
      harness.clock.value += 2 * DAY_MS;
      assert.equal(await tools.isKept(harness.clock.value), false);
    });
  }

  it('lets a part of a task without a pause expire at the latest 30 days after the end of the task', async () => {
    let harness = await tree();
    let tools = await toolFile(harness, 'deep');
    harness.editRow('T-1', { status: 'Done' });
    await harness.poll();
    await pass(harness);
    harness.clock.value += 31 * DAY_MS;
    assert.equal(await tools.isKept(harness.clock.value), false);
  });

  it('leaves a part alone that was closed earlier with its pause, and a resume of the board does not start it', async () => {
    let harness = await tree();
    let tools = await toolFile(harness, 'suspended');
    for (let id of [ROOT, 'suspended']) {
      change(harness, id, {
        columnId: 'rejected',
        lifecycle: 'idle',
      }, {
        enteredColumn: 'rejected',
        enteredColumnAt: 1,
        resolution: {
          status: 'cancelled',
          at: 1,
          byPerson: true,
        },
      });
    }
    harness.clock.value += 40 * DAY_MS;
    let before = [harness.service.getCard('suspended'), harness.service.getRunsForCard('suspended')];
    for (let turn = 0; turn < 3; turn++) await pass(harness);
    await harness.service.controlWorkflowBoard({ action: 'resume' }, HUMAN);
    await pass(harness);
    assert.deepEqual([harness.service.getCard('suspended'), harness.service.getRunsForCard('suspended')], before);
    let refused = harness.service.resumeWorkItem({
      cardId: 'suspended',
      reason: OWNER_PAUSE_REASON,
    }, HUMAN);
    assert.deepEqual([refused.ok, refused.reason], [false, 'card_closed']);
    assert.match(refused.error, /the task above it has ended/);
    assert.equal(await tools.finishedAt(), null);
    assert.equal(await tools.isKept(harness.clock.value), true);
    resumeTree(harness.service, ROOT, OWNER_PAUSE_REASON, HUMAN);
    assert.equal(harness.runOf('suspended').status, 'paused');
  });

  it('leaves a part alone that a person continued after an agent had closed the task', async () => {
    let harness = await tree();
    await harness.service.retireWorkItem({
      cardId: ROOT,
      reason: 'Not needed.',
    }, AGENT);
    let folder = path.join(harness.dir, 'queue');
    let file = fs.readdirSync(folder).map(name => path.join(folder, name))
      .find(name => name.endsWith('.json') && JSON.parse(fs.readFileSync(name, 'utf8')).tasks?.['T-1']);
    let journal = JSON.parse(fs.readFileSync(file, 'utf8'));
    journal.tasks['T-1'].state = 'done';
    fs.writeFileSync(file, JSON.stringify(journal));
    change(harness, 'suspended', {}, {
      humanAnswer: {
        at: harness.clock.value + 1,
        text: 'Go on with this part.',
      },
    });
    let { columnId } = harness.service.getCard('suspended');
    harness.editRow('T-1', {
      claim: '',
      status: 'Done',
    });
    await harness.poll();
    await pass(harness);
    assert.equal(harness.service.getCard('suspended').columnId, columnId);
    assert.equal(harness.runOf('suspended').status, 'paused');
  });

  it('by an agent leaves the run alone that the owner paused', async () => {
    let harness = await tree();
    let calls = [];
    let { requestFromChild } = harness.pool.proxy;
    harness.pool.proxy.requestFromChild = (server, method, payload, timeout) => {
      calls.push(payload?.name);
      return requestFromChild(server, method, payload, timeout);
    };
    for (let id of ['suspended', 'suspending']) {
      let result = await harness.service.retireWorkItem({
        cardId: id,
        reason: 'Not needed.',
      }, AGENT);
      assert.equal(result.ok, true);
      assert.equal(harness.runOf(id).status, 'paused');
      assert.ok(harness.service.getCard(id).blockers.includes(OWNER_PAUSE_REASON));
    }
    assert.ok(!calls.includes('cancel_task'));
  });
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
    let calls = harness.pool.calls.length;
    await pass(harness);
    assert.equal(lifecycleOf(harness), 'idle');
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
            startedAt: RECORDED_AT,
            name: 'claude',
            state: 'alive',
          },
        ],
      });
      let calls = harness.pool.calls.length;
      await pass(harness, tasksOf(harness, run));
      assert.deepEqual(labelOf(harness, 'work'), ['idle', 'paused', false]);
      assert.ok(latest(harness).suspension.settledAt);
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

  // The run of a paused card after a restart of the app, with what is recorded of its worker.
  async function restarted(identity, tasksOf = lostTasks) {
    let harness = await running();
    let run = latest(harness);
    await pause(harness, 'work');
    set(harness, `workflowRuns/${run.id}`, {
      ...latest(harness),
      workerProcesses: identity ? [identity] : null,
    });
    let tasks = tasksOf(harness, run);
    for (let task of tasks.values()) task.pid = identity?.pid;
    await pass(harness, tasks);
    return harness;
  }

  let assertHeld = (harness) => {
    let run = latest(harness);
    assert.deepEqual(labelOf(harness, 'work'), ['idle', 'paused', false]);
    assert.deepEqual([run.status, run.suspension.settledAt, run.suspension.reachedAt], ['paused', undefined, null]);
    assert.equal(harness.sg.get('workflowLeases/work')?.runId, run.id, 'the lease stays');
  };

  for (let [name, tasksOf] of [['lost', lostTasks], ['missing', () => new Map()]]) {
    it(`keeps the slot while the recorded worker lives and its task is ${name}, and a later stop is recorded`, async () => {
      let { identity } = await startWorker();
      let harness = await restarted(identity, tasksOf);
      assertHeld(harness);
      refuseStops(harness, []);
      await harness.service.controlWorkItem({
        cardId: 'work',
        action: 'cancel',
        reason: 'Not needed.',
      }, HUMAN);
      assert.deepEqual([latest(harness).status, latest(harness).stopRequest?.state], ['running', 'unconfirmed']);
    });
  }

  it('keeps the slot while a child of the ended worker lives', async () => {
    let { worker, identity } = await startWorker({ isLeader: true });
    worker.kill('SIGKILL');
    await once(worker, 'exit');
    assertHeld(await restarted(identity));
  });

  it('does not work when its task still reads as running but the recorded worker has ended', async () => {
    let harness = await restarted({
      pid: ENDED_PID,
      startedAt: RECORDED_AT,
      name: 'claude',
      state: 'alive',
    }, (_, run) => new Map(run.taskIds.map(id => [id, {
      id,
      status: 'running',
    }])));
    assertHeld(harness);
  });

  it('keeps the slot when nothing is known of the worker', async () => {
    assertHeld(await restarted(null, () => new Map()));
  });

  it('takes another process with the recorded pid for no proof of life', async () => {
    let { identity } = await startWorker();
    let harness = await restarted({
      ...identity,
      startedAt: identity.startedAt - DAY_MS,
      name: 'claude',
    }, () => new Map());
    assert.deepEqual(labelOf(harness, 'work'), ['idle', 'paused', false]);
    assert.ok(latest(harness).suspension.settledAt);
  });

  it('keeps the slot when the other process with the recorded pid leads a group', async () => {
    let { identity } = await startWorker({ isLeader: true });
    assertHeld(await restarted({
      ...identity,
      startedAt: identity.startedAt - DAY_MS,
      name: 'claude',
    }, () => new Map()));
  });

  it('keeps an edit and a resume of a person during the pass', async () => {
    let harness = await running();
    await pause(harness, 'work');
    await harness.suspend('work');
    change(harness, 'work', { lifecycle: 'running' });
    harness.readyCard('delivered');
    change(harness, 'delivered', { columnId: 'done' });
    // The look at the delivered card is the first wait of the pass.
    let reconciled = harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map(), { drive: true });
    harness.service.updateWorkItem({
      cardId: 'work',
      patch: { title: 'Edited meanwhile' },
    }, HUMAN);
    harness.service.resumeWorkItem({
      cardId: 'work',
      reason: OWNER_PAUSE_REASON,
    }, HUMAN);
    await reconciled;
    let { title, lifecycle, blockers } = harness.service.getCard('work');
    assert.deepEqual([title, lifecycle, blockers], ['Edited meanwhile', 'running', []]);
    assert.equal(latest(harness).status, 'running');
  });

  let countRuns = harness => harness.service.getRunsForCard('work').filter(run => !run.id.startsWith('recovery-')).length;
  let lift = harness => harness.service.resumeWorkItem({
    cardId: 'work',
    reason: OWNER_PAUSE_REASON,
  }, HUMAN);
  let recorded = (pid, startedAt = RECORDED_AT) => [
    {
      pid,
      startedAt,
      name: 'claude',
      state: 'alive',
    },
  ];
  let checkpointTasks = (harness, run) => new Map(run.taskIds.map(id => [id, {
    id,
    status: 'completed',
    suspended: { reachedAt: harness.clock.value },
  }]));

  for (let [name, tasksOf] of [
    ['a lost worker', lostTasks],
    ['a worker without a task record', () => new Map()],
    ['a worker at its checkpoint', checkpointTasks],
  ]) {
    it(`goes on after a resume during the pass that settles ${name}`, async () => {
      let harness = await running();
      let run = latest(harness);
      await pause(harness, 'work');
      set(harness, `workflowRuns/${run.id}`, {
        ...latest(harness),
        workerProcesses: recorded(ENDED_PID),
      });
      harness.readyCard('delivered');
      change(harness, 'delivered', { columnId: 'done' });
      // The look at the delivered card is the first wait of the pass.
      let reconciled = harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, tasksOf(harness, run), { drive: true });
      assert.deepEqual(lift(harness).resumedRunIds, [run.id]);
      await reconciled;
      assert.deepEqual([latest(harness).id, latest(harness).status, lifecycleOf(harness)], [run.id, 'running', 'running']);
      let count = countRuns(harness);
      await pass(harness, tasksOf === checkpointTasks ? tasksOf(harness, run) : lostTasks(harness, run));
      await pass(harness);
      await pass(harness);
      assert.equal(countRuns(harness), count + 1, 'one new run goes on');
      assert.deepEqual([latest(harness).status, lifecycleOf(harness)], ['running', 'running']);
    });
  }

  it('is not settled by a read of the board', async () => {
    let harness = await running();
    let run = latest(harness);
    await pause(harness, 'work');
    set(harness, `workflowRuns/${run.id}`, {
      ...latest(harness),
      workerProcesses: recorded(ENDED_PID),
    });
    let before = [harness.service.getCard('work'), latest(harness)];
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, lostTasks(harness, run));
    assert.deepEqual([harness.service.getCard('work'), latest(harness)], before);
  });

  // What the paused cards of an earlier version hold, and the tasks the first passes find.
  for (let [name, suspension, workerProcesses, tasksOf, hasRecovery] of [
    ['without a checkpoint, its worker lost', {}, recorded(ENDED_PID), lostTasks],
    ['without a checkpoint or a task record', {}, recorded(ENDED_PID), () => new Map()],
    ['at its checkpoint', { reachedAt: 2, sessionId: 'session-1' }, recorded(ENDED_PID), () => new Map()],
    ['at its checkpoint, with a newer recovery record', { reachedAt: 2, sessionId: 'session-1' }, null, () => new Map(), true],
  ]) {
    it(`starts one new run when the pause is lifted after an update: ${name}`, async () => {
      let harness = await running();
      let run = latest(harness);
      await pause(harness, 'work');
      change(harness, 'work', { lifecycle: 'running' });
      set(harness, `workflowRuns/${run.id}`, {
        ...latest(harness),
        suspension: {
          ...latest(harness).suspension,
          ...suspension,
        },
        workerProcesses,
      });
      if (hasRecovery) set(harness, 'workflowRuns/recovery-work', {
        id: 'recovery-work',
        boardId: harness.board.id,
        cardId: 'work',
        status: 'recovery_detected',
        taskIds: run.taskIds,
        startedAt: harness.clock.value,
        updatedAt: harness.clock.value,
      });
      let [count, calls] = [countRuns(harness), harness.pool.calls.length];
      for (let turn = 0; turn < 3; turn++) await pass(harness, tasksOf(harness, run));
      assert.equal(lifecycleOf(harness), 'idle');
      assert.deepEqual([countRuns(harness), harness.pool.calls.length], [count, calls], 'nothing starts before the lift');
      lift(harness);
      for (let turn = 0; turn < 3; turn++) await pass(harness, turn ? new Map() : lostTasks(harness, run));
      assert.equal(countRuns(harness), count + 1);
      assert.deepEqual([latest(harness).status, lifecycleOf(harness)], ['running', 'running']);
    });
  }

  it('is still shown as working while its worker runs to the checkpoint, also after a pass without its task', async () => {
    let harness = await running();
    await pause(harness, 'work');
    await pass(harness);
    await pass(harness, new Map(latest(harness).taskIds.map(id => [id, {
      id,
      status: 'running',
      pid: process.pid,
    }])));
    assert.deepEqual(labelOf(harness, 'work'), ['running', 'suspending', true]);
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
