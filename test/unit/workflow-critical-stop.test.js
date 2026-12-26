import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardHarness } from './fixtures/orchestration-board.js';

const HOUR_MS = 60 * 60 * 1000;

// A critical error ends the process of its run: the run is not resumed and no second run starts. A usage limit
// keeps its ordinary behaviour and records no critical reason.
describe('critical error stops of a worker run', () => {
  let harness;

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  async function runningCard(cardId) {
    harness.readyCard(cardId);
    await harness.service.orchestrateWorkItem({ cardId, force: true });
    await harness.finish(cardId, 'Plan: do the work.\nNEXT_STAGE: execute');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    return harness.runOf(cardId);
  }

  function runsOf(cardId) {
    return Object.values(harness.sg.get('workflowRuns') ?? {}).filter(item => item.cardId === cardId).length;
  }

  function stopWith(run, violation) {
    let runtimeTasks = new Map(run.taskIds.map(taskId => [taskId, {
      id: taskId,
      status: 'error',
      completedAt: harness.clock.value,
      error: 'The run was stopped.',
      ...(violation ? { routeViolation: violation } : {}),
    }]));
    return harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, runtimeTasks);
  }

  for (let reason of ['auth_mode', 'paid_credits', 'model_unauthorized']) {
    it(`stops a worker run on ${reason}: no resume, no timer retry, returned to the orchestrator`, async () => {
      harness = createBoardHarness();
      let run = await runningCard(`critical-${reason}`);
      let before = runsOf(`critical-${reason}`);
      await stopWith(run, { reason, message: 'Login stop.' });
      let stopped = harness.runOf(`critical-${reason}`);
      assert.equal(stopped.criticalReason, reason, 'the run records the critical reason');
      for (let pass = 0; pass < 3; pass += 1) {
        harness.clock.value += 10 * HOUR_MS;
        await harness.service.drainWorkflowQueue(harness.board.id, {});
      }
      assert.equal(runsOf(`critical-${reason}`), before, 'no second run is started');
      assert.equal(harness.runOf(`critical-${reason}`).status, stopped.status, 'the run is not resumed');
      let card = harness.sg.get(`workflowCards/critical-${reason}`);
      assert.equal(card.columnId, 'in-progress', 'the card stays put with the orchestrator');
      assert.equal(card.metadata.orchestratorReturns?.cause, 'route_stopped', 'the orchestrator receives the stop');
      assert.match(card.metadata.escalation?.detail ?? card.metadata.orchestratorReturns?.detail ?? '', /ended the process/, 'the stop names the critical error');
    });
  }

  it('leaves a usage limit to its ordinary behaviour and records no critical reason', async () => {
    harness = createBoardHarness();
    let run = await runningCard('limit-control');
    await stopWith(run, { reason: 'quota', message: 'Quota used up.' });
    let stopped = harness.runOf('limit-control');
    assert.equal(stopped.criticalReason ?? null, null);
  });
});
