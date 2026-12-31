import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { closeBoards, HUMAN, item, move, openBoard, split, stopBoard } from './fixtures/card-ordering-board.js';

const HOUR_MS = 60 * 60 * 1000;

function workedCard(harness, id, metadata = {}) {
  harness.readyCard(id, {
    columnId: 'in-progress',
  });
  let at = harness.clock.value;
  harness.sg.commit([{
    op: 'set',
    path: `workflowRuns/run-of-${id}`,
    value: {
      schema: 'workflow-run/v1',
      id: `run-of-${id}`,
      boardId: harness.board.id,
      cardId: id,
      status: 'completed',
      taskIds: [`task-of-${id}`],
      startedAt: at,
      completedAt: at + 1,
      updatedAt: at + 1,
    },
  }], 'test');
  harness.patchCard(id, {}, metadata);
}

let frozenIds = harness => harness.service.auditBoardLiveness(harness.board.id).frozen.map(entry => entry.cardId);

describe('stopped cards', () => {
  afterEach(closeBoards);

  it('does not report a card between two runs', () => {
    let harness = openBoard();
    workedCard(harness, 'between');
    assert.deepEqual(frozenIds(harness), []);
  });

  it('does not report a card whose next run is queued', () => {
    let harness = openBoard();
    workedCard(harness, 'queued');
    harness.clock.value += 2 * HOUR_MS;
    assert.deepEqual(frozenIds(harness), ['queued']);
    assert.equal(harness.service.enqueueWorkItem(harness.board, harness.card('queued'), {}).ok, true);
    assert.deepEqual(frozenIds(harness), []);
  });

  it('gives the reason and the time of a stop', () => {
    let harness = openBoard();
    workedCard(harness, 'stopped');
    let endedAt = harness.runOf('stopped').completedAt;
    harness.clock.value += 2 * HOUR_MS;
    let [frozen] = harness.service.auditBoardLiveness(harness.board.id).frozen;
    assert.equal(frozen.reason, 'No agent is working on it and nothing is queued.');
    assert.ok(frozen.since >= endedAt && frozen.since < endedAt + HOUR_MS);
  });

  it('reports a card in an automatic column that never ran, but no intake', () => {
    let harness = openBoard();
    harness.readyCard('no-contract', {
      acceptanceCriteria: [],
    });
    harness.readyCard('intake', {
      columnId: 'backlog',
    });
    assert.deepEqual(frozenIds(harness), [], 'a new card is no stop');
    harness.clock.value += 2 * HOUR_MS;
    let { frozen } = harness.service.auditBoardLiveness(harness.board.id);
    assert.deepEqual(frozen.map(entry => entry.cardId), ['no-contract']);
    assert.match(frozen[0].reason, /owner and acceptance criteria/);
  });

  it('reports a card that waits for a stopped card, but not one that waits for a working card', async () => {
    let harness = openBoard();
    workedCard(harness, 'upstream');
    harness.readyCard('downstream');
    harness.service.linkDependency({
      cardId: 'downstream',
      dependsOn: ['upstream'],
    });
    harness.clock.value += 2 * HOUR_MS;
    let { frozen } = harness.service.auditBoardLiveness(harness.board.id);
    assert.deepEqual(frozen.map(entry => entry.cardId).sort(), ['downstream', 'upstream']);
    assert.match(frozen.find(entry => entry.cardId === 'downstream').reason, /It waits for "Card upstream", which cannot go on/);
    harness.service.enqueueWorkItem(harness.board, harness.card('upstream'), {});
    assert.deepEqual(frozenIds(harness), []);
  });

  it('reports an idle chain of MAIN with the stop below it', async () => {
    let harness = openBoard();
    await split(harness, [item('part', 'shop')]);
    await harness.finish('task', 'The part is planned.\nWORKFLOW_RESULT: completed');
    harness.clock.value += 2 * HOUR_MS;
    let { frozen } = harness.service.auditBoardLiveness(harness.board.id);
    assert.deepEqual(frozen.map(entry => entry.cardId), ['task']);
    assert.match(frozen[0].reason, /"Part part" below it stopped/);
  });

  it('does not report a chain of MAIN that works', async () => {
    let harness = openBoard();
    await split(harness, [item('part', 'shop')]);
    await harness.call('task', move('part'));
    await harness.finish('task', 'The part works.\nWORKFLOW_RESULT: completed');
    harness.clock.value += 2 * HOUR_MS;
    assert.equal(harness.runOf('part').status, 'running');
    assert.deepEqual(frozenIds(harness), []);
  });

  it('announces a stop once, also after a restart, and shows it until the card goes on', async () => {
    let alerts = [];
    let onLivenessAlert = stopped => alerts.push(...stopped.map(entry => entry.cardId));
    let harness = openBoard({
      onLivenessAlert,
    });
    harness.readyCard('no-contract', {
      acceptanceCriteria: [],
    });
    harness.clock.value += 2 * HOUR_MS;
    await harness.service.reconcileTick.tickOnce();
    await harness.service.reconcileTick.tickOnce();
    assert.deepEqual(alerts, ['no-contract']);
    let waitingOf = board => board.service.getBoardProjection({ boardId: board.board.id }).cards
      .find(card => card.id === 'no-contract').waiting;
    assert.equal(waitingOf(harness).reason, 'stopped');
    assert.match(waitingOf(harness).message, /owner and acceptance criteria/);
    assert.ok(waitingOf(harness).since < harness.clock.value - HOUR_MS);

    await stopBoard(harness);
    let restarted = openBoard({
      dir: harness.dir,
      load: true,
      onLivenessAlert,
    });
    restarted.clock.value += 3 * HOUR_MS;
    await restarted.service.reconcileTick.tickOnce();
    assert.deepEqual(alerts, ['no-contract'], 'the restart announces nothing again');

    await restarted.service.updateWorkItem({
      cardId: 'no-contract',
      patch: {
        acceptanceCriteria: ['Done'],
      },
    }, HUMAN);
    await restarted.service.reconcileTick.tickOnce();
    await restarted.service.reconcileTick.tickOnce();
    assert.notEqual(waitingOf(restarted)?.reason, 'stopped');
    assert.equal(restarted.card('no-contract').metadata.stoppedSince, undefined);
  });

  it('does not count the record of a recovery as a run', async () => {
    let harness = openBoard();
    harness.readyCard('recorded', {
      acceptanceCriteria: [],
    });
    harness.sg.commit([{
      op: 'set',
      path: 'workflowRuns/recovery-recorded',
      value: {
        schema: 'workflow-run/v1',
        id: 'recovery-recorded',
        boardId: harness.board.id,
        cardId: 'recorded',
        status: 'recovery_detected',
        taskIds: [],
        startedAt: harness.clock.value,
        updatedAt: harness.clock.value,
      },
    }], 'test');
    await harness.service.reconcileWorkflowRecovery({ boardId: harness.board.id });
    assert.equal(harness.card('recorded').recoveryFlags.includes('needs_audit'), false);
    harness.clock.value += 2 * HOUR_MS;
    harness.service.escalateStaleCards(harness.board.id);
    assert.equal(harness.card('recorded').metadata.escalation, undefined, 'a card without a run is no stalled run');
  });

  it('gives a wait after a failed run its start and a due time', () => {
    let harness = openBoard();
    workedCard(harness, 'failed');
    let run = harness.runOf('failed');
    harness.sg.commit([{
      op: 'set',
      path: `workflowRuns/${run.id}`,
      value: {
        ...run,
        status: 'error',
      },
    }], 'test');
    harness.patchCard('failed', {
      recoveryFlags: ['needs_resume'],
    });
    let waiting = harness.service.cardWaiting('failed');
    assert.equal(waiting.reason, 'run_error');
    assert.ok(waiting.since >= run.startedAt);
    assert.equal(waiting.dueAt, waiting.since + HOUR_MS);
    assert.deepEqual(frozenIds(harness), []);
    harness.clock.value += 2 * HOUR_MS;
    assert.deepEqual(frozenIds(harness), ['failed'], 'a recovery past its time is a stop');
  });

  function dependentOf(harness, upstream, extra = {}) {
    harness.readyCard('dependent', extra);
    harness.service.linkDependency({
      cardId: 'dependent',
      dependsOn: [upstream],
    });
    assert.equal(harness.card('dependent').lifecycle, 'blocked');
  }

  function returnsOf(harness) {
    harness.service.releaseDependencies(harness.board.id);
    return harness.card('dependent').metadata.orchestratorReturns?.count ?? 0;
  }

  it('keeps a wait of more than a day for a working or paused card and counts no return', async () => {
    let harness = openBoard();
    harness.readyCard('long');
    await harness.service.orchestrateWorkItem({ cardId: 'long', force: true });
    dependentOf(harness, 'long');
    harness.clock.value += 25 * HOUR_MS;
    assert.equal(returnsOf(harness), 0, 'the prerequisite works');
    await harness.service.controlWorkItem({
      cardId: 'long',
      action: 'pause',
      reason: 'Owner hold.',
    });
    harness.clock.value += 25 * HOUR_MS;
    assert.equal(returnsOf(harness), 0, 'the owner paused the prerequisite');
    assert.equal(harness.card('dependent').lifecycle, 'blocked');
  });

  it('keeps such a wait between cards of one shared project copy', () => {
    let harness = openBoard();
    harness.sg.commit([{
      op: 'set',
      path: 'projects/shop',
      value: {
        ...harness.sg.get('projects/shop'),
        workingCopy: 'shared',
      },
    }], 'test');
    harness.readyCard('shared', {
      projectId: 'shop',
    });
    dependentOf(harness, 'shared', {
      projectId: 'shop',
    });
    harness.service.enqueueWorkItem(harness.board, harness.card('shared'), {});
    harness.clock.value += 25 * HOUR_MS;
    assert.equal(returnsOf(harness), 0);
  });

  it('still returns a wait for a stopped or missing prerequisite', () => {
    for (let missing of [false, true]) {
      let harness = openBoard();
      workedCard(harness, 'gone');
      dependentOf(harness, 'gone');
      if (missing) {
        harness.sg.commit([{
          op: 'delete',
          path: 'workflowCards/gone',
        }], 'test');
      }
      harness.clock.value += 25 * HOUR_MS;
      assert.equal(returnsOf(harness), 1, missing ? 'missing' : 'stopped');
    }
  });
});
