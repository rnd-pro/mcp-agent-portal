// What a row says about a card whose audit was stopped or did not complete: the board starts no new one by itself.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { cardStatus } from '../../src/node/tracker-queue/board-progress.js';

const DONE = 'WORKFLOW_RESULT: completed';
const PRIVATE_ANSWER = 'Only the orchestrator reads this.';

describe('the row of a card whose audit needs an order', () => {
  let harness;

  beforeEach(async () => {
    harness = createBoardHarness();
    harness.service.updateWorkflowBoard({
      patch: {
        mode: 'autonomous',
      },
      actor: 'test',
      reason: 'test',
    });
    harness.readyCard('page');
    await harness.service.orchestrateWorkItem({
      cardId: 'page',
      force: true,
    });
    await harness.finish('page', `Plan.\n${DONE}\nNEXT_STAGE: execute`);
    await harness.service.orchestrateWorkItem({
      cardId: 'page',
      force: true,
    });
    await harness.finish('page', 'Wrote the page.');
    await tick();
    await harness.finish('page', `Review it.\n${DONE}\nNEXT_STAGE: audit`);
    await tick();
    assert.equal(harness.runOf('page').roleRouting.stage, 'audit');
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  async function tick() {
    let filter = {
      boardId: harness.board.id,
    };
    await harness.service.reconcileWorkflowRuntimeTasks(filter, undefined, {
      drive: true,
    });
    await harness.service.reconcileWorkflowEscalations(filter);
    await harness.service.drainWorkflowQueue(harness.board.id, {});
  }

  function rowText() {
    let card = harness.service.getCard('page');
    let column = harness.service.ensureBoard().columns.find(item => item.id === card.columnId);
    return cardStatus(harness.service, card, column).report.reason;
  }

  it('promises no recovery after a person stopped it', async () => {
    await harness.service.controlWorkItem({
      cardId: 'page',
      action: 'stop',
      reason: 'test',
    });
    await tick();
    assert.match(rowText(), /The owner stopped this card\. Only a person starts it again/);
    assert.doesNotMatch(rowText(), /Scheduler/);
  });

  it('promises no recovery after a person cancelled it', async () => {
    await harness.service.controlWorkItem({
      cardId: 'page',
      action: 'cancel',
      reason: 'test',
    });
    await tick();
    assert.equal(harness.service.getCard('page').columnId, 'rejected');
    assert.doesNotMatch(rowText() ?? '', /Scheduler/);
  });

  it('names the cause and the orchestrator, without the answer of the ended audit', async () => {
    let run = harness.runOf('page');
    harness.sg.set(`tasks/${run.taskIds[0]}`, {
      status: 'error',
      completedAt: harness.clock.value,
      result: {
        response: PRIVATE_ANSWER,
      },
    });
    await tick();
    let { escalation } = harness.service.getCard('page').metadata;
    assert.ok(escalation.detail.includes(PRIVATE_ANSWER), 'the orchestrator reads the answer');
    assert.match(rowText(), /did not complete.*Orchestrator decides the next step at /);
    assert.doesNotMatch(rowText(), /Scheduler|Only the orchestrator reads this/);
  });

  it('goes to the orchestrator at once and only once when its time limit stopped it', async () => {
    let run = harness.runOf('page');
    harness.sg.set(`tasks/${run.taskIds[0]}`, {
      status: 'error',
      error: 'The run was stopped at its 2400s ceiling after 2400s.',
      stopped: {
        reason: 'ceiling',
        limitSeconds: 2400,
        elapsedSeconds: 2400,
      },
      completedAt: harness.clock.value,
    });
    let turns = harness.pool.calls.length;
    await tick();
    assert.equal(harness.runOf('page').roleRouting.stage, 'orchestrate');
    assert.match(harness.pool.calls.at(-1).prompt, /did not complete: The run was stopped at its 2400s ceiling/);
    // The project orchestrator reads it once, then MAIN, and then the owner is asked.
    for (let read of [1, 2, 2]) {
      assert.equal(harness.pool.calls.length, turns + read);
      if (harness.runOf('page').status === 'running') await harness.finish('page', 'Nothing decided.');
      harness.clock.value += 61 * 60_000;
      await tick();
    }
    assert.equal(harness.runOf('page').projectOrchestrator, 'main');
  });
});
