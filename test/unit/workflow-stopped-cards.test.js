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

  it('returns and shows a wait for a queued card that a blocker keeps from its start', async () => {
    let harness = openBoard();
    workedCard(harness, 'gone');
    dependentOf(harness, 'gone');
    harness.service.enqueueWorkItem(harness.board, harness.card('gone'), {});
    harness.service.updateWorkItem({
      cardId: 'gone',
      patch: {
        blockers: ['The contract is missing.'],
      },
    }, HUMAN);
    harness.clock.value += 25 * HOUR_MS;
    let frozen = harness.service.auditBoardLiveness(harness.board.id).frozen.find(entry => entry.cardId === 'dependent');
    assert.match(frozen.reason, /The contract is missing\./);
    assert.equal(returnsOf(harness), 1);
  });

  describe('beside work that a person starts', () => {
    function boardIn(mode) {
      let harness = openBoard({
        onLivenessAlert: () => {},
      });
      harness.service.updateWorkflowBoard({
        patch: {
          mode,
        },
        actor: 'test',
        reason: 'test',
      });
      return harness;
    }

    for (let mode of ['armed', 'manual', 'passive']) {
      it(`reports no wait for a card that nobody started, on a board that is ${mode}`, async () => {
        let harness = boardIn(mode);
        harness.readyCard('intake', {
          columnId: 'in-progress',
        });
        harness.readyCard('middle', {
          columnId: 'backlog',
        });
        harness.service.linkDependency({
          cardId: 'middle',
          dependsOn: ['intake'],
        });
        dependentOf(harness, 'middle');
        await harness.service.reconcileTick.tickOnce();
        harness.clock.value += 2 * HOUR_MS;
        await harness.service.reconcileTick.tickOnce();
        assert.deepEqual(frozenIds(harness), []);
      });

      it(`still reports a missing, rejected or stopped prerequisite beside it, on a board that is ${mode}`, () => {
        for (let [name, change] of Object.entries({
          missing: harness => harness.sg.commit([{
            op: 'delete',
            path: 'workflowCards/other',
          }], 'test'),
          rejected: harness => harness.patchCard('other', {
            columnId: 'rejected',
          }),
          stopped: () => {},
        })) {
          let harness = boardIn(mode);
          harness.readyCard('intake', {
            columnId: 'in-progress',
          });
          workedCard(harness, 'other');
          harness.readyCard('dependent');
          harness.service.linkDependency({
            cardId: 'dependent',
            dependsOn: ['intake', {
              cardId: 'other',
              releaseWhen: 'audit_passed',
            }],
          });
          change(harness);
          harness.clock.value += 2 * HOUR_MS;
          let frozen = harness.service.auditBoardLiveness(harness.board.id).frozen.find(entry => entry.cardId === 'dependent');
          assert.match(frozen?.reason ?? '', /other/, name);
        }
      });
    }

    it('names the condition that a closed prerequisite does not meet', () => {
      for (let [releaseWhen, text] of [['audit_passed', /done, but without a passed audit/], ['run_success', /done, but without a successful run/]]) {
        let harness = boardIn('armed');
        harness.readyCard('other', {
          columnId: 'done',
        });
        harness.readyCard('dependent');
        harness.service.linkDependency({
          cardId: 'dependent',
          dependsOn: [{
            cardId: 'other',
            releaseWhen,
          }],
        });
        harness.clock.value += 2 * HOUR_MS;
        let [{ reason }] = harness.service.auditBoardLiveness(harness.board.id).frozen;
        assert.match(reason, text);
        assert.doesNotMatch(reason, /rejected|circle/);
      }
    });

    it('announces a second stop by another prerequisite or cause, but no detail and no turn between two of them', async () => {
      let alerts = [];
      let harness = openBoard({
        onLivenessAlert: stopped => alerts.push(...stopped.filter(entry => entry.cardId === 'dependent').map(entry => entry.reason)),
      });
      harness.service.updateWorkflowBoard({
        patch: {
          mode: 'armed',
        },
        actor: 'test',
        reason: 'test',
      });
      for (let id of ['one', 'two']) {
        harness.readyCard(id, {
          columnId: 'in-progress',
        });
      }
      harness.readyCard('dependent');
      harness.service.linkDependency({
        cardId: 'dependent',
        dependsOn: ['one', 'two'],
      });
      let passWith = async blockers => {
        for (let [id, list] of Object.entries(blockers)) {
          harness.patchCard(id, {
            blockers: list,
          });
        }
        harness.clock.value += 2 * HOUR_MS;
        await harness.service.reconcileTick.tickOnce();
        await harness.service.reconcileTick.tickOnce();
        return alerts.length;
      };
      assert.equal(await passWith({ one: ['No access.'] }), 1);
      assert.equal(await passWith({ one: [] }), 1);
      assert.equal(harness.card('dependent').metadata.stoppedSince, undefined);
      assert.equal(await passWith({ one: ['Try 1 of 3 failed.'] }), 2, 'another cause');
      assert.equal(await passWith({ one: ['Try 2 of 3 failed.'] }), 2, 'a detail');
      assert.match(harness.card('dependent').metadata.stoppedSince.reason, /Try 2 of 3/);
      assert.equal(await passWith({ one: [], two: ['No access.'] }), 3, 'another prerequisite');
      assert.equal(await passWith({ one: ['Try 3 of 3 failed.'] }), 3, 'both were announced');
      assert.equal(await passWith({ one: [] }), 3);
    });

    it('judges a dense plan without walking each path', () => {
      for (let waitsForPerson of [false, true]) {
        let harness = boardIn(waitsForPerson ? 'armed' : 'autonomous');
        harness.readyCard('c0', waitsForPerson ? {
          columnId: 'in-progress',
        } : {
          acceptanceCriteria: [],
        });
        for (let index = 1; index < 20; index += 1) {
          harness.readyCard(`c${index}`);
          harness.service.linkDependency({
            cardId: `c${index}`,
            dependsOn: [1, 2, 3].filter(back => back <= index).map(back => `c${index - back}`),
          });
        }
        harness.clock.value += 2 * HOUR_MS;
        let get = harness.sg.get;
        let reads = 0;
        harness.sg.get = (...args) => {
          if (args[0] === 'workflowCards/c0' && (reads += 1) > 2000) throw new Error('The audit walks each path.');
          return get.apply(harness.sg, args);
        };
        try {
          assert.equal(frozenIds(harness).length, waitsForPerson ? 0 : 20);
        } finally {
          harness.sg.get = get;
        }
      }
    });

    it('reports no wait for a card in a column that a person moves on', () => {
      let harness = boardIn('autonomous');
      workedCard(harness, 'held');
      harness.service.updateWorkflowColumn({
        columnId: 'in-progress',
        patch: {
          automation: {
            autoAdvance: false,
          },
        },
      });
      dependentOf(harness, 'held');
      harness.clock.value += 2 * HOUR_MS;
      assert.deepEqual(frozenIds(harness), []);
    });
  });

  for (let mode of ['stopped', 'maintenance']) {
    it(`ends the record of a stop on a board that is ${mode}, and shows none on a closed card`, async () => {
      let harness = openBoard({
        onLivenessAlert: () => {},
      });
      harness.readyCard('no-contract', {
        acceptanceCriteria: [],
      });
      harness.clock.value += 2 * HOUR_MS;
      await harness.service.reconcileTick.tickOnce();
      assert.ok(harness.card('no-contract').metadata.stoppedSince);
      harness.patchCard('no-contract', {
        columnId: 'rejected',
      });
      let shown = harness.service.getBoardProjection({ boardId: harness.board.id }).cards.find(card => card.id === 'no-contract');
      assert.notEqual(shown?.waiting?.reason, 'stopped');
      harness.service.updateWorkflowBoard({
        patch: {
          mode,
        },
        actor: 'test',
        reason: 'test',
      });
      await harness.service.reconcileTick.tickOnce();
      assert.equal(harness.card('no-contract').metadata.stoppedSince, undefined);
    });
  }
});
