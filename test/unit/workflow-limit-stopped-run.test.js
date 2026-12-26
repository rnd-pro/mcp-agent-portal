import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';

const MINUTE = 60_000;

// The result Agent Pool reports for a run its time limit ended.
let limited = (reason = 'ceiling') => ({
  error: 'The run was stopped at its 2400s ceiling after 2400s.',
  result: {
    response: '',
    errors: [`Codex was interrupted (timeout: ${reason}). Inspect the run before resuming.`],
    exitCode: null,
    signal: 'SIGTERM',
    stopped: { reason, limitSeconds: 2400, elapsedSeconds: 2400 },
    outcome: { process: { code: null, signal: 'SIGTERM', timeout: reason }, turn: { status: 'interrupted', finalAnswer: '' }, tools: [], workflowResult: null },
  },
});

describe('a run that its own limit stopped', () => {
  let harness;

  beforeEach(() => {
    harness = createBoardHarness();
    harness.readyCard('task');
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  let stages = () => harness.pool.calls.map(call => call.route.stage);
  let card = () => harness.service.getCard('task');

  async function tick() {
    await harness.service.reconcileWorkflowEscalations({ boardId: harness.board.id });
    await harness.service.drainWorkflowQueue(harness.board.id, {});
  }

  // The end arrives as the notification of Agent Pool; the board reads the task record it leaves.
  async function end({ error, result }) {
    let [taskId] = harness.runOf('task').taskIds;
    new TaskRouter({ stateGraph: harness.sg, broadcastMonitor() {} })
      .route({ params: { taskId, type: 'error', data: { error, result, meta: { status: 'error', error, completedAt: harness.clock.value } } } });
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id });
  }

  async function execute() {
    await harness.service.orchestrateWorkItem({ cardId: 'task', force: true });
    await harness.finish('task', 'Plan: do the work.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
  }

  // MAIN reads the stop once before the owner is asked.
  async function assertOnlyMainFollows(count) {
    for (let pass = 0; pass < 3; pass++) {
      harness.clock.value += 61 * MINUTE;
      await tick();
      if (harness.runOf('task').status === 'running') await harness.finish('task', 'Nothing to add.');
    }
    assert.equal(stages().length, count);
    assert.equal(harness.runOf('task').projectOrchestrator, 'main');
    assert.equal(card().metadata.escalation.kind, 'needs_human');
  }

  for (let reason of ['ceiling', 'inactivity']) {
    it(`goes back to the orchestrator at once and only once (${reason})`, async () => {
      await execute();
      await end(limited(reason));
      assert.deepEqual([harness.runOf('task').status, harness.runOf('task').stopped.reason], ['error', reason], 'the record is true');
      assert.equal(card().metadata.escalation, undefined, 'no failed attempt is counted or given back');
      await tick();
      assert.deepEqual(stages(), ['orchestrate', 'execute', 'orchestrate']);
      await harness.finish('task', 'Nothing to add.');
      await assertOnlyMainFollows(4);
    });
  }

  it('does not restart a stopped orchestrator turn by itself', async () => {
    await harness.service.orchestrateWorkItem({ cardId: 'task', force: true });
    await end(limited());
    for (let pass = 0; pass < 4; pass++) {
      harness.clock.value += 20 * MINUTE;
      await tick();
    }
    assert.deepEqual(stages(), ['orchestrate', 'orchestrate']);
    await assertOnlyMainFollows(2);
  });

  it('asks the orchestrator for one diagnosis after a failure of the environment', async () => {
    await execute();
    await end({ error: 'Sandbox rejected the command', result: { response: '', errors: ['Sandbox rejected the command'], exitCode: 1 } });
    assert.equal(harness.runOf('task').status, 'error');
    assert.equal(card().metadata.escalation, undefined, 'the failure is not counted a second way');
    assert.equal(card().metadata.runRecovery.owner, 'project');
    await tick();
    assert.deepEqual(stages(), ['orchestrate', 'execute', 'orchestrate']);
    assert.match(harness.pool.calls.at(-1).prompt, /Sandbox rejected the command[^]*RECOVERY_DECISION/);
  });

  it('waits for the limit of the provider first, and diagnoses a failed resume only without a limit', async () => {
    await execute();
    let resumeFailure = { provider: 'claude', sessionId: '5f607182-0000-4000-8000-000000000003', evidence: 'uncertain' };
    let until = harness.clock.value + 60 * MINUTE;
    await end({ error: 'Usage limit reached', result: { providerLimit: { until }, resumeFailure } });
    assert.equal(card().metadata.runRecovery, undefined);
    await tick();
    assert.deepEqual(stages(), ['orchestrate', 'execute'], 'the wait costs no turn');

    harness.clock.value = until;
    for (let pass = 0; pass < 4 && stages().length < 3; pass++) {
      harness.clock.value += 20 * MINUTE;
      await tick();
    }
    assert.equal(stages().length, 3, 'one ordinary turn takes the card on after the reset');
    await end({ error: 'The conversation could not be resumed.', result: { resumeFailure } });
    assert.deepEqual([card().metadata.runRecovery.phase, card().metadata.runRecovery.evidence], ['diagnose', 'uncertain']);
  });
});
