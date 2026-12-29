import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { agentPrincipal } from '../../src/node/server/principal.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';

// The board moves no card on an outcome: a worker, an auditor or a guard delivers it to the project
// orchestrator, which alone moves the card.
describe('workflow board: no automatic card move', () => {
  let harness;

  beforeEach(() => {
    harness = createBoardHarness();
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  let card = () => harness.service.getCard('task');
  let stages = () => harness.pool.calls.map(call => call.route.stage);

  async function wake() {
    harness.clock.value += 60 * 60 * 1000;
    await harness.service.reconcileWorkflowEscalations({ boardId: harness.board.id });
    await harness.service.drainWorkflowQueue(harness.board.id, {});
  }

  async function retryWake() {
    await harness.service.reconcileWorkflowEscalations({ boardId: harness.board.id });
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    let dueAt = card().metadata.escalation?.nextAttemptAt;
    if (!dueAt || dueAt <= harness.clock.value) return;
    let calls = harness.pool.calls.length;
    harness.clock.value = dueAt - 10000;
    await harness.service.reconcileWorkflowEscalations({ boardId: harness.board.id });
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    assert.equal(harness.pool.calls.length, calls, 'retry waits for its backoff');
    harness.clock.value = dueAt + 1;
    await harness.service.reconcileWorkflowEscalations({ boardId: harness.board.id });
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    let entries = Object.values(harness.sg.get('workflowQueueEntries') ?? {});
    let entry = entries.find(item => item.cardId === 'task');
    if (!entry?.notBefore || entry.notBefore <= harness.clock.value) return;
    harness.clock.value = entry.notBefore - 10000;
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    assert.equal(harness.pool.calls.length, calls, 'queued retry waits for admission');
    harness.clock.value = entry.notBefore + 1;
    await harness.service.drainWorkflowQueue(harness.board.id, {});
  }

  // The orchestrator's plan hands the card to execute; the executor finishes.
  async function executed(report = 'Done.\nWORKFLOW_RESULT: completed') {
    harness.readyCard('task');
    await harness.service.orchestrateWorkItem({ cardId: 'task', force: true });
    await harness.finish('task', 'Plan: do the work.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    await harness.finish('task', report);
  }

  // The audit verdict as the reconcile tick reads it.
  async function judged(text) {
    harness.requestFixtureStage(harness.runOf('task'), text);
    let runtimeTasks = new Map(harness.runOf('task').taskIds.map(taskId => [taskId, {
      id: taskId,
      status: 'completed',
      completedAt: harness.clock.value,
      events: [
        {
          text,
        },
      ],
    }]));
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, runtimeTasks, { drive: true });
  }

  function transitionByTurn(toColumnId) {
    let run = harness.runOf('task');
    return harness.service.requestWorkflowTransition({
      cardId: 'task',
      toColumnId,
      reason: 'The orchestrator decides.',
    }, {
      principal: agentPrincipal({ slug: run.leaseOwner }),
    });
  }

  it('keeps a finished execution in place and wakes the orchestrator there, without running it again', async () => {
    await executed();
    assert.equal(card().columnId, 'in-progress');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    assert.deepEqual(stages(), ['orchestrate', 'execute'], 'the finished stage is not admitted again');

    await wake();

    assert.equal(card().columnId, 'in-progress');
    assert.deepEqual(stages(), ['orchestrate', 'execute', 'orchestrate']);
    assert.match(harness.pool.calls.at(-1).prompt, /the card stays in column "in-progress"/);
    assert.match(harness.pool.calls.at(-1).prompt, /workflow_board action=request_stage/);
    let prompt = harness.pool.calls.at(-1).prompt;
    assert.match(prompt, /WORKFLOW_RESULT:.*after the report/);
    assert.doesNotMatch(prompt, /NEXT_STAGE:/);
  });

  it('starts the audit only after the orchestrator moved the card, and leaves the verdict where it is', async () => {
    await executed();
    await wake();

    let moved = await transitionByTurn('quality-audit');
    assert.equal(moved.status, 'accepted');
    await harness.finish('task', 'Sent to the audit.\nWORKFLOW_RESULT: completed');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    assert.equal(stages().at(-1), 'audit');

    await judged('A criterion is unmet.\nCOMPLETION_PROOF: FAIL');
    assert.equal(card().columnId, 'quality-audit');
    await wake();
    assert.equal(card().columnId, 'quality-audit');
    assert.equal(stages().at(-1), 'orchestrate');

  });

  it('starts a new audit when the orchestrator names it, from execution and from the audit column itself', async () => {
    await executed();
    for (let round = 1; round <= 2; round += 1) {
      await wake();
      await judged('Audit it.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: audit');
      await harness.service.drainWorkflowQueue(harness.board.id, {});
      assert.equal(card().columnId, 'quality-audit');
      assert.equal(stages().at(-1), 'audit');
      assert.equal(stages().filter(stage => stage === 'audit').length, round);
      await judged('A criterion is unmet.\nCOMPLETION_PROOF: FAIL');
    }
  });

  it('lets the orchestrator turn move its own card back out of execution, and no other agent', async () => {
    await executed('Tests failed.\nESCALATION_KIND: rework\nESCALATION_DETAIL: Correct the failing case.\nWORKFLOW_RESULT: blocked');
    assert.equal(card().columnId, 'in-progress');
    await retryWake();
    let run = harness.runOf('task');
    let lease = harness.sg.get('workflowLeases/task');
    assert.equal(run.status, 'running');
    assert.equal(lease.runId, run.id);
    assert.ok(lease.leaseExpiresAt > harness.clock.value);

    let other = await harness.service.requestWorkflowTransition({
      cardId: 'task',
      toColumnId: 'ready',
      reason: 'Not the lease owner.',
    }, {
      principal: agentPrincipal({ slug: 'backend-engineer' }),
    });
    assert.equal(other.status, 'blocked');
    assert.ok(other.gateResult.failures.some(failure => failure.gate === 'active_run_blocks_move'));
    assert.equal(card().columnId, 'in-progress');
    assert.equal((await transitionByTurn('ready')).status, 'accepted');
    assert.equal(card().columnId, 'ready');
  });

  it('blocks another agent while a run remains active even if its lease has expired', async () => {
    await executed();
    await wake();
    let run = harness.runOf('task');
    let lease = harness.sg.get('workflowLeases/task');
    assert.equal(run.status, 'running');
    assert.equal(lease.runId, run.id);
    harness.clock.value = lease.leaseExpiresAt + 1;
    let other = await harness.service.requestWorkflowTransition({
      cardId: 'task', toColumnId: 'ready', reason: 'The lease expired.',
    }, { principal: agentPrincipal({ slug: 'backend-engineer' }) });
    assert.equal(other.status, 'blocked');
    assert.equal(card().columnId, 'in-progress');
  });

  it('retains the named wait without generating a fresh run', async () => {
    await executed();
    await wake();
    harness.readyCard('child-1');
    let key = harness.runOf('task').projectOrchestrator;
    harness.readyCard('child-1');
    await harness.finish('task', 'WAIT_FOR: child-1 | Awaiting audit evidence\nWORKFLOW_RESULT: completed');
    await wake();
    assert.deepEqual(stages(), ['orchestrate', 'execute', 'orchestrate']);
    let inbox = harness.service.orchestration.inboxes.state(key);
    assert.equal(inbox.reason, 'Awaiting audit evidence');
    assert.deepEqual(inbox.waitingFor, ['child-1']);
    assert.ok(!card().metadata.awaitingHuman);
  });

  it('delivers the return once and allows a concrete correction', async () => {
    await executed();
    await wake();
    assert.equal(harness.pool.calls.at(-1).prompt.match(/Queued returns \(1\)/g)?.length, 1);
    await harness.finish('task', 'Fix the uncovered race.\nWORKFLOW_RESULT: needs_follow_up\nNEXT_STAGE: execute');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    assert.deepEqual(stages(), ['orchestrate', 'execute', 'orchestrate', 'execute']);
  });

  it('preserves the plan verbatim and suppresses a whitespace-only retry', async () => {
    harness.readyCard('task');
    await harness.service.orchestrateWorkItem({ cardId: 'task', force: true });
    let requestPlan = plan => {
      let run = harness.runOf('task');
      let result = harness.service.requestWorkflowStage({
        cardId: 'task', runId: run.id, stage: 'execute', plan,
      }, {
        principal: agentPrincipal({ slug: run.roleRouting.agent }), verifiedTaskId: run.taskIds[0],
      });
      assert.equal(result.ok, true);
    };
    let plan = '  Plan: do the work.\n';
    requestPlan(plan);
    await harness.finish('task', 'Plan submitted.\nWORKFLOW_RESULT: completed');
    assert.equal(card().metadata.plan.text, plan);
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    await harness.finish('task', 'Done.\nWORKFLOW_RESULT: completed');
    await wake();
    requestPlan('\nPlan: do the work.  ');
    await harness.finish('task', 'Plan submitted.\nWORKFLOW_RESULT: completed');
    assert.equal(card().metadata.orchestratorBlock.cause, 'duplicate_plan');
    assert.equal(card().metadata.plan.text, plan);
    assert.deepEqual(stages(), ['orchestrate', 'execute', 'orchestrate']);
  });

  for (let [scenario, answer] of [
    ['no decision', 'Looked at it.\nWORKFLOW_RESULT: completed'],
    ['duplicate plan', 'Plan: do the work.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute'],
  ]) {
    it(`${scenario} waits for new input instead of waking itself`, async () => {
      await executed();
      await wake();
      await harness.finish('task', answer);
      assert.equal(card().metadata.orchestratorBlock.cause, scenario === 'no decision' ? 'undecided' : 'duplicate_plan');
      await wake();
      await harness.service.drainWorkflowQueue(harness.board.id, {});
      // MAIN reads the stop once and names no next step either.
      assert.equal(harness.runOf('task').projectOrchestrator, 'main');
      await harness.finish('task', 'Looked at it.\nWORKFLOW_RESULT: completed');
      await wake();
      await harness.service.drainWorkflowQueue(harness.board.id, {});
      // No card is above it, so the owner is asked. The board moves it for no other reason.
      assert.equal(card().columnId, 'needs-decision');
      assert.equal(card().metadata.escalation.kind, 'needs_human');
      assert.equal(card().metadata.ownerHoldQuestion.columnId, 'in-progress');
      assert.equal(card().metadata.orchestratorBlock.cause, 'undecided');
      assert.deepEqual(stages(), ['orchestrate', 'execute', 'orchestrate', 'orchestrate']);
    });
  }

  it('wakes the orchestrator again after a failed turn, a bounded number of times', async () => {
    await executed();
    await wake();
    await harness.finish('task', 'The model call failed.', 'error');
    assert.equal(card().columnId, 'in-progress');
    await retryWake();
    assert.deepEqual(stages(), ['orchestrate', 'execute', 'orchestrate', 'orchestrate']);
    for (let turn = 0; turn < 10; turn += 1) {
      if (harness.runOf('task').status === 'running') {
        await harness.finish('task', 'The model call failed.', 'error');
      }
      await retryWake();
    }
    assert.equal(card().metadata.ownerHoldQuestion.columnId, 'in-progress');
    assert.equal(harness.service.cardWaiting('task').reason, 'human', 'the owner is asked');
    assert.equal(stages().filter(stage => stage === 'execute').length, 1);
    assert.ok(harness.pool.calls.length < 12, 'the wakes stop');
  });

  it('shows a card resting for the orchestrator as waiting', async () => {
    await executed();
    let waiting = harness.service.cardWaiting('task');
    assert.equal(waiting?.owner, 'orchestrator');
    assert.equal(card().columnId, 'in-progress');
  });
});
