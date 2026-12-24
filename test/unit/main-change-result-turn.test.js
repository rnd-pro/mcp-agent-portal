// The card whose turn started a restart or an update gets one turn with the result: real MAIN turns on a test board.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { MAIN_RIGHTS_STATE_PATH, saveRecord } from '../../src/node/main-rights/right-record.js';
import { noticeRuntimeChange } from '../../src/node/orchestration/runtime-signals.js';
import { createChangeResults } from '../../src/node/runtime-continuity/change-results.js';
import { handoverFile, writeDurable } from '../../src/node/runtime-continuity/desktop-recovery.js';
import { managedRestartFile } from '../../src/node/runtime-continuity/managed-restart.js';
import { HUMAN, UNDECIDED, closeBoards, item, openBoard, split, stopBoard } from './fixtures/card-ordering-board.js';

const COMMIT = 'a'.repeat(40);
const CHANGE = 'change-1';
const TARGET = 'release-card';

describe('the turn that follows a restart or an update MAIN started', () => {
  let harness;

  beforeEach(async () => {
    harness = openBoard();
    harness.clock.value = Date.now() - 60_000;
    await harness.task('task');
  });

  afterEach(closeBoards);

  let turns = () => harness.turns('task').length;
  let block = () => harness.card('task').metadata.orchestratorBlock?.cause;
  let prompt = () => harness.pool.calls.at(-1).prompt;

  /** What the applied right leaves: its pending entry and the notice. */
  function apply(right = 'restart', cardId = 'task') {
    let { taskIds } = harness.runOf(cardId);
    saveRecord(harness.sg, { id: CHANGE, right, action: 'apply', taskId: taskIds[0], pending: true, failed: false, at: new Date().toISOString() });
    noticeRuntimeChange(harness.sg, {
      id: CHANGE,
      right,
      authorization: { cardId: TARGET, commit: COMMIT },
      runs: 3,
      deadlineMs: 1000,
    });
  }

  /** The real report of a healthy backend, whose clock is later than the result from here on. */
  function report(right, phase) {
    let authorization = { cardId: TARGET, taskId: 'any', commit: COMMIT };
    if (right === 'restart') {
      writeDurable(managedRestartFile(harness.dir), {
        id: CHANGE, phase, authorization, requestedAt: 1000, updatedAt: 3000, drain: { suspended: 0 }, reason: null,
      });
    } else {
      writeDurable(handoverFile(harness.dir), {
        id: CHANGE, phase, authorization, stateDir: harness.dir, previousCommit: COMMIT, commit: COMMIT, fromGeneration: 1, generation: 2,
      });
    }
    createChangeResults({
      stateDir: harness.dir,
      stateGraph: harness.sg,
      claimed: () => /** @type {any} */ ({ commit: COMMIT, generation: 2, activationId: CHANGE }),
      wake: () => {},
    }).report();
    harness.clock.value = Date.now() + 1000;
  }

  for (let [right, phase] of [['restart', 'done'], ['restart', 'cancelled'], ['restart', 'failed'],
    ['update', 'committed'], ['update', 'rolled_back'], ['update', 'cancelled']]) {
    it(`starts once with the result of ${right} ${phase} after its run ended before the drain`, async () => {
      apply(right);
      await harness.finish('task', UNDECIDED);
      await harness.tick();
      assert.deepEqual([turns(), block()], [1, undefined], 'the card waits for the result');
      report(right, phase);
      await harness.tick();
      assert.equal(turns(), 2);
      let told = prompt().split('\n').filter(text => text.includes(CHANGE));
      assert.equal(told.length, 1, 'the result is told once');
      for (let part of [phase, `right ${right}`, TARGET, COMMIT, '3 running tasks']) assert.ok(told[0].includes(part), `${part}: ${told[0]}`);

      report(right, phase);
      await harness.tick();
      await harness.finish('task', UNDECIDED);
      report(right, phase);
      await harness.tick();
      assert.deepEqual([turns(), block()], [2, 'undecided'], 'no further turn, and undecided as any other');
    });
  }

  it('starts no further turn after another backend start', async () => {
    apply();
    await harness.finish('task', UNDECIDED);
    report('restart', 'done');
    await harness.tick();
    await harness.finish('task', UNDECIDED);
    await stopBoard(harness);
    harness = openBoard({ dir: harness.dir, load: true });
    harness.clock.value = Date.now() + 5000;
    report('restart', 'done');
    await harness.tick();
    assert.deepEqual([turns(), block()], [2, 'undecided']);
  });

  for (let [name, early] of [['before', false], ['after', true]]) {
    it(`gives a suspended run that resumes ${name} the report one turn with the result`, async () => {
      apply();
      let run = harness.runOf('task');
      harness.sg.merge(`workflowRuns/${run.id}`, { suspension: { reason: 'restart', requestedAt: 1, taskIds: run.taskIds } });
      if (early) report('restart', 'done');
      await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map([[run.taskIds[0], {
        id: run.taskIds[0],
        status: 'done',
        completedAt: harness.clock.value,
        suspended: { at: harness.clock.value, reason: 'restart' },
        events: [],
      }]]));
      await harness.tick();
      assert.equal(turns(), 2, 'it resumes at once');
      if (!early) {
        await harness.finish('task', UNDECIDED);
        await harness.tick();
        assert.deepEqual([turns(), block()], [2, undefined]);
        report('restart', 'done');
        await harness.tick();
      }
      let told = harness.pool.calls.filter(call => call.prompt.includes('Managed restart change-1: done'));
      assert.deepEqual([turns(), told.length], [early ? 2 : 3, 1]);
      await harness.finish('task', UNDECIDED);
      await harness.tick();
      assert.deepEqual([turns(), block()], [early ? 2 : 3, 'undecided']);
    });
  }

  it('gives the result to its card also when the turn of another card took it from the inbox', async () => {
    apply();
    await harness.finish('task', UNDECIDED);
    harness.patchCard('task', { recoveryFlags: ['blocked'] });
    report('restart', 'done');
    await harness.task('other');
    await harness.finish('other', UNDECIDED);
    assert.deepEqual(harness.service.orchestration.inboxes.pending('main'), []);
    assert.equal(turns(), 1, 'paused');
    harness.patchCard('task', { recoveryFlags: [] });
    await harness.tick();
    assert.equal(turns(), 2);
    assert.equal(prompt().split('\n').filter(text => text.includes(CHANGE)).length, 1);
  });

  it('tells a parent with open child cards the result, too', async () => {
    await harness.finish('task', UNDECIDED);
    await split(harness, [item('a', 'shop')], 'parent');
    apply('restart', 'parent');
    await harness.finish('parent', UNDECIDED);
    report('restart', 'done');
    await harness.tick();
    await harness.tick();
    assert.equal(harness.turns('parent').length, 2);
    assert.deepEqual([turns(), block()], [1, 'undecided'], 'a card that started nothing stays as it is');
  });

  for (let [name, patch, metadata] of [
    ['a paused', { recoveryFlags: ['blocked'] }, {}],
    ['a dependency-held', { dependsOn: ['missing'] }, {}],
    ['a blocked', { blockers: ['needs access'] }, {}],
    ['a terminal', { columnId: 'done' }, {}],
  ]) {
    it(`leaves ${name} card alone and keeps the result in the inbox`, async () => {
      apply();
      await harness.finish('task', UNDECIDED);
      harness.patchCard('task', patch, metadata);
      report('restart', 'done');
      await harness.tick();
      assert.equal(turns(), 1);
      assert.equal(harness.service.orchestration.inboxes.pending('main').length, 1);
    });
  }

  it('leaves a card that asks the owner alone', async () => {
    apply();
    await harness.finish('task', 'ESCALATION_DETAIL: Which one?\nWORKFLOW_RESULT: needs_human');
    report('restart', 'done');
    await harness.tick();
    assert.equal(turns(), 1);
    assert.equal(harness.service.orchestration.inboxes.pending('main').length, 1);
  });

  it('does not keep an answer of the owner waiting for the result', async () => {
    apply();
    await harness.finish('task', UNDECIDED);
    harness.service.replyToCard({ cardId: 'task', body: 'Go on with the other part.' }, HUMAN);
    await harness.tick();
    assert.equal(turns(), 2);
  });

  it('does not let the turn of another card wait for the change', async () => {
    apply();
    await harness.finish('task', UNDECIDED);
    await harness.task('other');
    await harness.finish('other', UNDECIDED);
    assert.equal(harness.card('other').metadata.orchestratorBlock?.cause, 'undecided');
  });

  it('marks the turn undecided when the change never began', async () => {
    apply();
    saveRecord(harness.sg, { ...harness.sg.get(`${MAIN_RIGHTS_STATE_PATH}/${CHANGE}`), pending: false, failed: true });
    await harness.finish('task', UNDECIDED);
    await harness.tick();
    assert.deepEqual([turns(), block()], [1, 'undecided']);
  });
});
