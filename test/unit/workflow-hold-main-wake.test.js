import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
import { agentPrincipal } from '../../src/node/server/principal.js';
import { hasActiveEscalation } from '../../src/iso/workflow-board.js';
import { OWNER_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';
import { readProcessIdentity } from '../../packages/agent-pool-mcp/src/operations/process-identity.js';

const AGENT = {
  principal: agentPrincipal({
    slug: 'orchestrator',
  }),
};
const MAIN = 'tracker-t-1';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const QUEUE = {
  eligibleStatuses: ['New'],
  donePatch: {
    status: 'Ready for Review',
  },
};
const LAYOUT = {
  'id': 'T-1',
  'title': 'Layout',
  'status': 'New',
  'Task #': '1',
};
const HOLD_TEXT = 'stop or cancel';

// A child run whose stop cannot be proven and that needs a person reaches MAIN as an outcome of its own: one turn of MAIN
// reads the reason, and the owner is asked only after that turn, once.
describe('a held child run wakes its MAIN card before the owner is asked', () => {
  let harnesses = [];
  let children = [];

  afterEach(async () => {
    for (let child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
    }
    children = [];
    let open = harnesses;
    harnesses = [];
    for (let harness of open) {
      await harness.close();
      harness.remove();
    }
  });

  function open() {
    let harness = createTrackerHarness({
      rows: [LAYOUT],
      autoStatuses: ['new'],
      stageField: 'stage',
      queueOptions: QUEUE,
    });
    harnesses.push(harness);
    useMainCoordinator(harness, 'shop');
    harness.service.updateWorkflowBoard({
      patch: { mode: 'autonomous' },
      actor: 'test',
      reason: 'test',
    });
    return {
      ...harness,
      async tick() {
        for (let pass = 0; pass < 3; pass++) {
          await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map(), { drive: true });
          await harness.service.reconcileWorkflowEscalations({ boardId: harness.board.id });
          await harness.service.drainWorkflowQueue(harness.board.id, {});
        }
      },
      async hours(count) {
        for (let hour = 0; hour < count; hour++) {
          harness.clock.value += DAY / 24;
          await this.tick();
        }
        await harness.poll();
      },
      card: (id = MAIN) => harness.service.getCard(id),
      patchCard(id, metadata, extra = {}) {
        let card = harness.service.getCard(id);
        harness.sg.commit([
          {
            op: 'set',
            path: `workflowCards/${id}`,
            value: {
              ...card,
              ...extra,
              metadata: {
                ...card.metadata,
                ...metadata,
              },
              version: card.version + 1,
            },
          },
        ], 'test');
      },
      runsOf: id => harness.service.getRunsForCard(id),
      runOf: id => harness.service.getRunsForCard(id)[0],
      turnCount: () => harness.service.getRunsForCard(MAIN).length,
      questions: () => harness.alerts.filter(alert => alert.reason === 'task_needs_decision'),
    };
  }

  async function startedWithChild(parent = MAIN) {
    let harness = open();
    await harness.poll();
    await harness.service.decomposeWorkItem({
      cardId: parent,
      childColumnId: 'backlog',
      childItems: [{
        id: 'a',
        title: 'Part a',
        projectId: 'shop',
        owner: 'orchestrator',
        acceptanceCriteria: ['Done'],
      }],
    }, AGENT);
    await harness.finish(MAIN, 'WAIT_FOR: a | the part\nWORKFLOW_RESULT: completed');
    await harness.tick();
    return harness;
  }

  // The child run is running and its stop is not confirmed. With `process` the run has a recorded process of its own.
  function loseChildRun(harness, process = null) {
    let run = harness.runOf('a');
    let processes = process ? [process] : [];
    harness.sg.commit([{
      op: 'set',
      path: `workflowRuns/${run.id}`,
      value: {
        ...run,
        status: 'running',
        workerProcesses: processes,
        stopRequest: {
          action: 'lost',
          at: harness.clock.value,
          state: 'unconfirmed',
          taskIds: run.taskIds,
          error: 'lost',
          processes,
          calls: 3,
          lastCallAt: harness.clock.value,
        },
      },
    }], 'test');
    harness.clock.value += 2 * HOUR;
  }

  async function spawnChild() {
    let child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.push(child);
    for (let attempt = 0; attempt < 50 && !readProcessIdentity(child.pid); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    let identity = readProcessIdentity(child.pid);
    assert.ok(identity, 'the child process has a recorded identity');
    return { child, identity };
  }

  it('gives MAIN one turn with the reason, and no owner question before that turn', async () => {
    let harness = await startedWithChild();
    let before = harness.turnCount();
    loseChildRun(harness);
    await harness.tick();
    assert.equal(harness.turnCount(), before + 1, 'MAIN gets exactly one turn for the held child');
    assert.equal(harness.questions().length, 0, 'the owner is not asked before that turn');
    assert.equal(hasActiveEscalation(harness.card()), false, 'MAIN carries no escalation yet');
  });

  it('gives the MAIN turn the reason with the run id and the words "stop or cancel", without a new child start', async () => {
    let harness = await startedWithChild();
    loseChildRun(harness);
    let childRunId = harness.runOf('a').id;
    let callsBefore = harness.pool.calls.length;
    await harness.tick();
    let turn = harness.runsOf(MAIN).at(-1);
    let newCalls = harness.pool.calls.slice(callsBefore);
    assert.equal(newCalls.length, 1, 'exactly one delegate call in this pass: the MAIN turn, none for the held child');
    let [prompt] = newCalls;
    assert.ok(turn, 'a MAIN turn exists');
    assert.ok(JSON.stringify(prompt).includes(childRunId), 'the MAIN turn names the held child run');
    assert.ok(JSON.stringify(prompt).includes(HOLD_TEXT), 'the turn says the run needs a stop or a cancel');
  });

  it('settles the held run when a person cancels it, and starts exactly one new run when it is ordered again', async () => {
    let harness = await startedWithChild();
    loseChildRun(harness);
    await harness.tick();
    let childRunsBefore = harness.runsOf('a').length;
    await harness.service.controlWorkItem({ cardId: 'a', action: 'cancel', reason: 'test' }, AGENT);
    let run = harness.runOf('a');
    assert.equal(run.stopRequest, null, 'the stop request is settled');
    assert.equal(run.status, 'cancelled', 'the held run is cancelled');
    assert.equal(harness.runsOf('a').length, childRunsBefore, 'the cancel starts no run');
    await harness.tick();
    assert.equal(harness.runsOf('a').length, childRunsBefore + 1, 'exactly one new run starts after the cancel');
    let running = harness.runsOf('a').filter(item => ['running', 'requested'].includes(item.status));
    assert.equal(running.length, 1, 'only one of the card runs is live');
  });

  it('stamps the due time of a held run once and keeps it over repeated passes', async () => {
    let harness = await startedWithChild();
    loseChildRun(harness);
    await harness.tick();
    let dueTime = () => harness.runOf('a').stopRequest?.personDueAt ?? null;
    let stamp = dueTime();
    assert.ok(Number.isFinite(stamp), 'the hold has its due time after the first pass');
    await harness.hours(4);
    assert.equal(dueTime(), stamp, 'the due time does not move over repeated passes');
  });

  it('wakes MAIN once and does not wake it again while the same stop is held', async () => {
    let harness = await startedWithChild();
    loseChildRun(harness);
    await harness.tick();
    let before = harness.turnCount();
    await harness.tick();
    await harness.hours(3);
    assert.equal(harness.turnCount(), before, 'no further MAIN turn for the same hold');
  });

  it('lets MAIN read the hold and do nothing: exactly one owner question, asked after its finished turn', async () => {
    let harness = await startedWithChild();
    loseChildRun(harness);
    await harness.tick();
    await harness.finish(MAIN, 'WAIT_FOR: a | the part\nWORKFLOW_RESULT: completed');
    let turnsAfterRead = harness.turnCount();
    await harness.hours(24);
    assert.equal(harness.turnCount(), turnsAfterRead, 'MAIN gets no further turn for this hold');
    assert.equal(harness.questions().length, 1, 'exactly one owner question over 24 hourly passes');
    assert.equal(harness.questions()[0].reason, 'task_needs_decision');
    assert.equal(harness.row('T-1').status, 'Waiting for user');
  });

  it('keeps a living recorded process unproven: one MAIN turn with the reason, no second run, one question, then the process end withdraws it', async () => {
    let harness = await startedWithChild();
    let { child, identity } = await spawnChild();
    loseChildRun(harness, identity);
    await harness.tick();
    let runsBefore = harness.runsOf('a').length;
    await harness.finish(MAIN, 'WAIT_FOR: a | the part\nWORKFLOW_RESULT: completed');
    let turnsAfterRead = harness.turnCount();
    await harness.hours(24);
    assert.equal(harness.runsOf('a').length, runsBefore, 'no second run beside the living process');
    assert.equal(harness.turnCount(), turnsAfterRead, 'no second MAIN turn for this hold');
    assert.equal(harness.questions().length, 1, 'one owner question after the column budget');
    child.kill('SIGKILL');
    await once(child, 'exit');
    await harness.hours(2);
    assert.equal(harness.questions().length, 1, 'the question is not repeated after the process ended');
  });

  it('lets MAIN read a newer question of the same child once more', async () => {
    let harness = await startedWithChild();
    loseChildRun(harness);
    await harness.tick();
    await harness.finish(MAIN, 'WAIT_FOR: a | the part\nWORKFLOW_RESULT: completed');
    await harness.hours(24);
    let turns = harness.turnCount();
    let run = harness.runOf('a');
    let later = harness.clock.value + 5 * HOUR;
    harness.sg.commit([{
      op: 'set',
      path: `workflowRuns/${run.id}`,
      value: {
        ...run,
        stopRequest: {
          ...run.stopRequest,
          at: later,
          lastCallAt: later,
          personDueAt: later,
        },
      },
    }], 'test');
    harness.clock.value = later + 1;
    await harness.tick();
    assert.equal(harness.turnCount(), turns + 1, 'MAIN reads the newer question');
  });

  it('does not wake MAIN or ask the owner while the child card is paused by the owner', async () => {
    let harness = await startedWithChild();
    harness.patchCard('a', {}, { blockers: [OWNER_PAUSE_REASON] });
    loseChildRun(harness);
    let before = harness.turnCount();
    await harness.hours(24);
    assert.equal(harness.turnCount(), before, 'no MAIN turn while the owner pause holds');
    assert.equal(harness.questions().length, 0, 'no owner question while the owner pause holds');
    assert.deepEqual(harness.card('a').blockers ?? [], [OWNER_PAUSE_REASON], 'the pause is unchanged');
  });

  it('after the owner resumes the paused child, MAIN gets one turn with the reason, before any question, and no second child run', async () => {
    let harness = await startedWithChild();
    harness.patchCard('a', {}, { blockers: [OWNER_PAUSE_REASON] });
    loseChildRun(harness);
    await harness.hours(2);
    let turns = harness.turnCount();
    let childRuns = harness.runsOf('a').length;
    harness.service.resumeWorkItem({ cardId: 'a', reason: OWNER_PAUSE_REASON }, {});
    await harness.tick();
    assert.equal(harness.turnCount(), turns + 1, 'MAIN reads the held child exactly once after the lift');
    assert.equal(harness.questions().length, 0, 'no owner question before that MAIN turn');
    assert.equal(harness.runsOf('a').length, childRuns, 'no second child run starts while the stop is unproven');
    assert.equal(harness.runOf('a').stopRequest?.state, 'unconfirmed', 'the stop stays unproven');
  });

  it('does not wake MAIN or ask the owner while MAIN itself is paused by the owner', async () => {
    let harness = await startedWithChild();
    loseChildRun(harness);
    harness.patchCard(MAIN, {}, { blockers: [OWNER_PAUSE_REASON] });
    let before = harness.turnCount();
    await harness.hours(3);
    assert.equal(harness.turnCount(), before, 'no MAIN turn while MAIN is paused');
    assert.equal(harness.questions().length, 0, 'no owner question while MAIN is paused');
    assert.deepEqual(harness.card().blockers ?? [], [OWNER_PAUSE_REASON], 'the pause is unchanged');
  });
});
