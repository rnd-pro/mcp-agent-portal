// The card whose turn started a restart or an update gets one turn with the result: real MAIN turns on a test board.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { normalizeWorkflowReturnEvent } from '../../src/iso/workflow-board.js';
import { MAIN_RIGHTS_STATE_PATH, saveRecord } from '../../src/node/main-rights/right-record.js';
import { noticeRuntimeChange } from '../../src/node/orchestration/runtime-signals.js';
import { createChangeResults } from '../../src/node/runtime-continuity/change-results.js';
import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';
import { workingRevision } from '../../src/node/project-graph/content-revision.js';
import { handoverFile, writeDurable } from '../../src/node/runtime-continuity/desktop-recovery.js';
import { managedRestartFile } from '../../src/node/runtime-continuity/managed-restart.js';
import { HUMAN, UNDECIDED, closeBoards, item, openBoard, split, stopBoard } from './fixtures/card-ordering-board.js';

const COMMIT = 'a'.repeat(40);
const CHANGE = 'change-1';
const TARGET = 'release-card';

let waitingReturn = (eventId, detail) => normalizeWorkflowReturnEvent({ kind: 'discovered', detail }, {
  now: 1, correlationId: 'task', raisedBy: 'daemon', routed: true, eventId,
});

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
  let queued = () => Object.values(harness.sg.get('workflowQueueEntries') ?? {}).filter(entry => entry.cardId === 'task');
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
  function report(right, phase, { interruptedDrainId, taskId = harness.sg.get(`${MAIN_RIGHTS_STATE_PATH}/${CHANGE}`)?.taskId } = {}) {
    let authorization = { cardId: TARGET, taskId, commit: COMMIT };
    if (right === 'restart') {
      writeDurable(managedRestartFile(harness.dir), {
        id: CHANGE, phase, authorization, interruptedDrainId, requestedAt: 1000, updatedAt: 3000, drain: { suspended: 0 }, reason: null,
      });
    } else {
      writeDurable(handoverFile(harness.dir), {
        id: CHANGE, phase, authorization, interruptedDrainId, stateDir: harness.dir, previousCommit: COMMIT, commit: COMMIT, fromGeneration: 1, generation: 2,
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

  // The columns a task passes on its way, by real transitions; a reply of the owner starts MAIN's turn where the card rests.
  let ROUTE = ['in-progress', 'quality-audit', 'commit-publish'];

  async function restIn(columnId) {
    let asks = columnId === 'needs-decision';
    await harness.finish('task', asks ? 'ESCALATION_DETAIL: Now?\nWORKFLOW_RESULT: needs_human' : UNDECIDED);
    await harness.tick();
    if (asks) assert.equal(harness.card('task').columnId, columnId);
    let columns = ROUTE.slice(0, ROUTE.indexOf(columnId) + 1);
    for (let toColumnId of columns) {
      if (toColumnId === 'commit-publish') {
        let audited = harness.service.updateWorkItem({ cardId: 'task', patch: {}, checks: { audit: { status: 'passed' } } }, HUMAN);
        assert.equal(audited.ok, true, audited.failures?.[0].reason);
      }
      let moved = await harness.service.requestWorkflowTransition({ cardId: 'task', toColumnId, reason: 'next', force: true }, HUMAN);
      assert.equal(harness.card('task').columnId, toColumnId, JSON.stringify(moved));
      if (harness.runOf('task').status === 'running') await harness.finish('task', 'Checked.\nCOMPLETION_PROOF: PASS\nWORKFLOW_RESULT: completed');
    }
    harness.service.replyToCard({ cardId: 'task', body: 'Update the app now.' }, HUMAN);
    await harness.tick();
    assert.equal(harness.runOf('task').status, 'running', 'the reply starts a turn');
    assert.equal(harness.runOf('task').roleRouting.stage, 'orchestrate');
    assert.equal(harness.card('task').columnId, asks ? 'ready' : columnId);
  }

  for (let columnId of ['ready', ...ROUTE, 'needs-decision']) {
    for (let [right, phase] of [['restart', 'done'], ['update', 'committed']]) {
      it(`starts one turn with the result of the ${right} after a reply in ${columnId}`, async () => {
        await restIn(columnId);
        let before = turns();
        let rests = harness.card('task').columnId;
        apply(right);
        await harness.finish('task', UNDECIDED);
        await harness.tick();
        assert.deepEqual([turns(), block()], [before, undefined], 'it waits for the result');
        report(right, phase);
        await harness.tick();
        assert.equal(turns(), before + 1);
        assert.equal(prompt().split('\n').filter(text => text.includes(CHANGE)).length, 1);
        assert.equal(harness.card('task').columnId, rests, 'the board moves no card');
        await harness.finish('task', UNDECIDED);
        report(right, phase);
        await harness.tick();
        assert.equal(turns(), before + 1, 'no further turn');
      });
    }
  }

  for (let columnId of ['ready', 'in-progress', 'commit-publish']) {
    it(`starts the turn in ${columnId} also when the result comes after days`, async () => {
      await restIn(columnId);
      let before = turns();
      apply('update');
      await harness.finish('task', UNDECIDED);
      for (let hour = 0; hour < 60; hour++) {
        harness.clock.value += 3_600_000;
        await harness.tick();
      }
      assert.equal(turns(), before, 'nothing starts before the result');
      let late = harness.clock.value;
      report('update', 'committed');
      harness.clock.value = late + 1000;
      await harness.tick();
      assert.deepEqual([turns(), block()], [before + 1, undefined]);
      await harness.finish('task', UNDECIDED);
      await harness.tick();
      assert.equal(turns(), before + 1);
    });
  }

  describe('without a result in its time', () => {
    function stall() {
      apply('restart');
      writeDurable(managedRestartFile(harness.dir), {
        id: CHANGE,
        phase: 'stop_backend',
        authorization: { cardId: TARGET, taskId: harness.runOf('task').taskIds[0], commit: COMMIT },
        fromGeneration: 1,
        requestedAt: 1000,
        updatedAt: 3000,
      });
    }

    function check() {
      let results = createChangeResults({
        stateDir: harness.dir,
        stateGraph: harness.sg,
        claimed: () => /** @type {any} */ ({ commit: COMMIT, generation: 2, activationId: null }),
        wake: () => {},
      });
      for (let pass = 0; pass < 24; pass += 1) results.recheck();
      harness.clock.value = Date.now() + 1000;
    }

    it('gives the card one turn with the evidence, and one more with a late result', async () => {
      stall();
      await harness.finish('task', UNDECIDED);
      await harness.tick();
      assert.equal(turns(), 1, 'it waits for the result');
      check();
      await harness.tick();
      assert.equal(turns(), 2);
      assert.match(prompt(), /Portal restart change-1 gave no result in its time: phase stop_backend/);
      check();
      await harness.finish('task', UNDECIDED);
      check();
      await harness.tick();
      assert.equal(turns(), 2, 'one turn for one stall');
      report('restart', 'done');
      await harness.tick();
      assert.equal(turns(), 3);
      assert.match(prompt(), /Managed restart change-1: done/);
    });

    it('starts no turn on a card the owner paused before it is resumed', async () => {
      stall();
      await harness.finish('task', UNDECIDED);
      await harness.service.controlWorkItem({ cardId: 'task', action: 'pause', reason: 'Owner hold.' }, HUMAN);
      check();
      await harness.tick();
      assert.equal(turns(), 1);
      harness.service.resumeWorkItem({ cardId: 'task', reason: 'Owner hold.' }, HUMAN);
      await harness.tick();
      assert.equal(turns(), 2);
      assert.match(prompt(), /gave no result in its time/);
    });

    it('takes a change within its time as work and not as a stop', async () => {
      apply('update');
      await harness.finish('task', UNDECIDED);
      harness.clock.value += 5 * 3_600_000;
      harness.service.escalateStaleCards(harness.board.id);
      assert.equal(harness.card('task').metadata.escalation, undefined);
      assert.deepEqual(harness.service.auditBoardLiveness(harness.board.id).frozen, []);
    });
  });

  it('keeps the undecided mark where the board starts no turn by itself', async () => {
    await restIn('in-progress');
    apply();
    harness.service.updateWorkflowBoard({ patch: { mode: 'armed' }, actor: 'test', reason: 'test' });
    await harness.finish('task', UNDECIDED);
    assert.equal(block(), 'undecided');
  });

  for (let [name, hold] of [
    ['a stop at the start', { orchestratorBlock: { cause: 'reengagement_cap', detail: 'Stopped.', at: 1 }, routeRefusal: { kind: 'start' } }],
    ['a stop at the start after a long rest', {
      orchestratorBlock: { cause: 'reengagement_cap', detail: 'Stopped.', at: 1 },
      routeRefusal: { kind: 'start' },
      escalation: { kind: 'needs_decision', detail: 'Card task has rested in column "ready" for over 1h.', firstAt: 1, lastAt: 1 },
    }],
    ['a stop of other attempts', { orchestratorBlock: { cause: 'reengagement_cap', detail: 'Stopped.', at: 1 } }],
    ['a limit of returns', { orchestratorBlock: { cause: 'return_cap', detail: 'Stopped.', at: 1 } }],
  ]) {
    it(`does not lift ${name}`, async () => {
      apply();
      await harness.finish('task', UNDECIDED);
      harness.patchCard('task', {}, hold);
      report('restart', 'done');
      await harness.tick();
      assert.deepEqual([turns(), block()], [1, hold.orchestratorBlock.cause]);
    });
  }

  let UNDECIDED_STOP = {
    orchestratorBlock: { cause: 'undecided', detail: 'No decision.', at: 1 },
    returns: [waitingReturn('guard-task-1-undecided', 'No decision.')],
  };

  it('lifts a stop that came only from the missing decision', async () => {
    apply();
    await harness.finish('task', UNDECIDED);
    harness.patchCard('task', {}, UNDECIDED_STOP);
    report('restart', 'done');
    await harness.tick();
    assert.deepEqual([turns(), block()], [2, undefined]);
    assert.doesNotMatch(prompt(), /No decision\./);
    await harness.finish('task', UNDECIDED);
    await harness.tick();
    assert.equal(turns(), 2);
  });

  it('leaves the stop of a paused card as it is', async () => {
    apply();
    await harness.finish('task', UNDECIDED);
    harness.patchCard('task', { recoveryFlags: ['blocked'] }, UNDECIDED_STOP);
    report('restart', 'done');
    await harness.tick();
    assert.deepEqual([turns(), block()], [1, 'undecided']);
  });

  for (let [name, columnId, patch, more] of [
    ['', 'in-progress', {}, 1],
    ['', 'commit-publish', {}, 1],
    [', but not past a blocker', 'commit-publish', { blockers: ['needs access'] }, 0],
    [', but not past a pause', 'commit-publish', { recoveryFlags: ['blocked'] }, 0],
  ]) {
    it(`takes a waiting return in ${columnId} into the same turn${name}`, async () => {
      await restIn(columnId);
      let before = turns();
      apply();
      await harness.finish('task', UNDECIDED);
      harness.patchCard('task', patch, {
        returns: [waitingReturn('found-1', 'A child found something.')],
      });
      report('restart', 'done');
      await harness.tick();
      assert.equal(turns(), before + more);
      if (!more) return;
      assert.match(prompt(), /A child found something/);
      await harness.finish('task', UNDECIDED);
      await harness.tick();
      assert.equal(turns(), before + 1);
    });
  }

  it('starts no turn for a waiting return in commit-publish when the card started no change', async () => {
    await restIn('commit-publish');
    let before = turns();
    await harness.finish('task', UNDECIDED);
    harness.patchCard('task', {}, { returns: [waitingReturn('found-1', 'A child found something.')], orchestratorBlock: undefined });
    assert.equal(harness.service.cardWaiting('task').reason, 'hold');
    await harness.tick();
    assert.equal(turns(), before);
    assert.equal(harness.card('task').metadata.returns[0].consumedAt ?? null, null);
  });

  it('keeps the waiting return of a paused card in commit-publish until the resume', async () => {
    await restIn('commit-publish');
    let before = turns();
    apply();
    await harness.finish('task', UNDECIDED);
    harness.patchCard('task', { recoveryFlags: ['blocked'] }, { returns: [waitingReturn('found-1', 'A child found something.')] });
    report('restart', 'done');
    await harness.tick();
    let held = harness.card('task');
    assert.deepEqual([turns(), held.lifecycle, held.metadata.returns[0].consumedAt ?? null], [before, 'idle', null]);
    assert.deepEqual(queued(), []);
    harness.patchCard('task', { recoveryFlags: [] });
    await harness.tick();
    assert.equal(turns(), before + 1);
    assert.match(prompt(), /A child found something\./);
    await harness.finish('task', UNDECIDED);
    await harness.tick();
    assert.equal(turns(), before + 1);
  });

  it('closes a card with a valid commit decision without a turn for the result', async () => {
    let repo = path.join(harness.dir, 'repo');
    let git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo });
    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    await restIn('quality-audit');
    let before = turns();
    apply();
    await harness.finish('task', UNDECIDED);
    harness.patchCard('task', { cwd: repo });
    let { key: artifactRevision } = await workingRevision(repo);
    let at = harness.clock.value;
    harness.sg.merge('workflowChecks/task', {
      cardId: 'task',
      checks: { audit: { status: 'passed', signedBy: 'code-reviewer', artifactRevision, at } },
      updatedAt: at,
    });
    harness.patchCard('task', {}, {
      commitDecision: { decision: 'no_commit', reason: 'A report.', at, artifactRevision, scopeRevision: scopeRevision(harness.card('task')) },
    });
    report('restart', 'done');
    await harness.tick();
    assert.deepEqual([turns(), harness.card('task').columnId], [before, 'done']);
  });

  it('starts no turn on a closed card and writes nothing to it', async () => {
    apply();
    await harness.finish('task', UNDECIDED);
    harness.patchCard('task', { columnId: 'done' });
    report('restart', 'done');
    let { version } = harness.card('task');
    await harness.tick();
    assert.deepEqual([turns(), harness.card('task').version], [1, version]);
  });

  let record = (collection, value) => harness.sg.commit([{ op: 'set', path: `${collection}/${value.id}`, value }], 'test');
  for (let [name, hold] of [
    ['has a blocker', () => harness.patchCard('task', { blockers: ['needs access'] })],
    ['waits for a dependency', () => harness.patchCard('task', { dependsOn: ['missing'] })],
    ['is blocked', () => harness.patchCard('task', { lifecycle: 'blocked' })],
    ['has an active run', () => record('workflowRuns', {
      ...harness.runOf('task'), id: 'run-other', status: 'running', taskIds: ['other-task'], routing: null, roleRouting: { stage: 'execute' },
    })],
    ['is leased', () => record('workflowLeases', { id: 'task', cardId: 'task', leaseExpiresAt: Date.now() + 3_600_000 })],
    ['is queued', () => record('workflowQueueEntries', {
      id: 'later', admissionId: 'later', cardId: 'task', boardId: harness.board.id, columnId: 'ready', enqueuedAt: 1, notBefore: Date.now() + 3_600_000,
      queueEpoch: harness.sg.get(`workflowQueueEpoch/${harness.board.id}`) ?? 0,
    })],
  ]) {
    it(`starts no turn and lifts no stop while the card ${name}`, async () => {
      apply();
      await harness.finish('task', UNDECIDED);
      harness.patchCard('task', {}, UNDECIDED_STOP);
      hold();
      report('restart', 'done');
      let started = harness.pool.calls.length;
      await harness.tick();
      assert.deepEqual([harness.pool.calls.length, block()], [started, 'undecided']);
      assert.equal(harness.card('task').metadata.orchestratorTurn, undefined);
    });
  }

  it('starts that turn also when the turn of another card took the result from the inbox', async () => {
    await restIn('commit-publish');
    let before = turns();
    apply();
    await harness.finish('task', UNDECIDED);
    harness.patchCard('task', { recoveryFlags: ['blocked'] }, { returns: [waitingReturn('found-1', 'A child found something.')] });
    report('restart', 'done');
    await harness.task('other');
    await harness.finish('other', UNDECIDED);
    await harness.tick();
    assert.deepEqual(harness.service.orchestration.inboxes.pending('main'), []);
    assert.equal(turns(), before, 'paused');
    harness.patchCard('task', { recoveryFlags: [] });
    await harness.tick();
    assert.equal(turns(), before + 1);
    for (let text of ['A child found something.', CHANGE]) assert.ok(prompt().includes(text), text);
  });

  it('does not replay a journal result when the interrupted inbox write succeeds later', async t => {
    harness.service.updateWorkflowBoard({ patch: { mode: 'armed' }, actor: 'test', reason: 'Armed pickup' });
    apply();
    await harness.finish('task', UNDECIDED);
    let commit = harness.sg.commit.bind(harness.sg);
    let write = t.mock.method(harness.sg, 'commit', (ops, ...args) => {
      if (ops.some(op => op.path === 'orchestratorInboxes/main')) throw new Error('Inbox unavailable');
      return commit(ops, ...args);
    });
    assert.throws(() => report('restart', 'done'), /Inbox unavailable/);
    write.mock.restore();
    harness.clock.value = Date.now() + 1000;
    await harness.tick();
    assert.equal(turns(), 2);
    assert.equal(prompt().split(CHANGE).length, 2);
    await harness.finish('task', UNDECIDED);
    report('restart', 'done');
    await harness.tick();
    assert.equal(turns(), 2);
    harness.service.replyToCard({ cardId: 'task', body: 'Check the other part.' }, HUMAN);
    await harness.tick();
    assert.equal(turns(), 3);
    assert.ok(!prompt().includes(CHANGE));
  });

  it('keeps a result arriving after inbox admission for exactly the next MAIN turn', async t => {
    apply();
    await harness.finish('task', UNDECIDED);
    let { inboxes } = harness.service.orchestration;
    let start = inboxes.startTurn;
    t.mock.method(inboxes, 'startTurn', (...args) => {
      let admitted = start(...args);
      report('restart', 'done');
      return admitted;
    }, { times: 1 });
    harness.service.replyToCard({ cardId: 'task', body: 'Check the other part.' }, HUMAN);
    await harness.tick();
    assert.equal(turns(), 2);
    assert.ok(!prompt().includes(CHANGE));
    await harness.finish('task', UNDECIDED);
    await harness.tick();
    assert.equal(prompt().split(CHANGE).length, 2);
    await harness.finish('task', UNDECIDED);
    await harness.tick();
    assert.equal(turns(), 3);
    assert.deepEqual(inboxes.pending('main'), []);
  });

  it('recognizes a journal result in the prompt even when its timestamp follows the start of the turn', async () => {
    harness.service.updateWorkflowBoard({ patch: { mode: 'armed' }, actor: 'test', reason: 'Armed pickup' });
    apply();
    await harness.finish('task', UNDECIDED);
    let beforeReport = harness.clock.value;
    report('restart', 'done');
    harness.clock.value = beforeReport;
    await harness.tick();
    assert.equal(prompt().split(CHANGE).length, 2);
    await harness.finish('task', UNDECIDED);
    harness.clock.value = Date.now() + 1000;
    await harness.tick();
    assert.deepEqual([turns(), block()], [2, 'undecided']);
  });

  function refusePoolStart(error) {
    let attempts = 0;
    let { proxy } = harness.pool;
    let { requestFromChild } = proxy;
    proxy.requestFromChild = async (server, method, payload, ...rest) => {
      if (server === 'agent-pool' && payload?.name === 'delegate_task') {
        attempts++;
        throw error;
      }
      return requestFromChild.call(proxy, server, method, payload, ...rest);
    };
    return () => attempts;
  }

  async function reload() {
    let { dir } = harness;
    await stopBoard(harness);
    harness = openBoard({ dir, load: true });
    harness.clock.value = Date.now() + 5000;
  }

  it('keeps an uncertain MAIN delivery for diagnosis even when its message mentions capacity', async () => {
    apply('update');
    await harness.finish('task', UNDECIDED);
    let attempts = refusePoolStart(Object.assign(new Error('Connection lost while at capacity'), { deliveryUnknown: true }));
    report('update', 'rolled_back');
    await harness.tick();
    let run = harness.runOf('task');
    assert.equal(run.deliveryUnknown, true);
    assert.equal(block(), 'run_recovery');
    assert.equal(harness.card('task').metadata.orchestratorBlock.runId, run.id);
    harness.clock.value += 3_600_000;
    await harness.tick();
    assert.deepEqual([turns(), attempts(), queued().length], [2, 1, 0]);
  });

  it('keeps the rollback result queued until Agent Pool is running and delivers it once across restarts', async () => {
    harness.service.updateWorkflowBoard({ patch: { mode: 'armed' }, actor: 'test', reason: 'Armed pickup' });
    apply('update');
    await harness.finish('task', UNDECIDED);
    await reload();
    let attempts = refusePoolStart(Object.assign(new Error('Server not running'), {
      code: 'server_not_running',
      server: 'agent-pool',
    }));
    report('update', 'rolled_back');
    await harness.tick();
    let [entry] = queued();
    assert.deepEqual([turns(), attempts(), harness.pool.calls.length, queued().length], [1, 1, 0, 1]);
    assert.equal(entry.capacityWait.reason, 'server_not_running');
    assert.ok(entry.notBefore > harness.clock.value);
    assert.equal(harness.service.orchestration.inboxes.read('main').runId, null);
    await harness.tick();
    assert.equal(attempts(), 1);
    await reload();
    harness.clock.value = entry.notBefore + 1;
    await harness.tick();
    let run = harness.runOf('task');
    assert.deepEqual([turns(), harness.pool.calls.length, run.launch.trigger], [2, 1, 'runtime']);
    assert.equal(prompt().split(CHANGE).length, 2);
    assert.match(prompt(), /rolled_back/);
    assert.deepEqual(run.runtimeResultIds, [prompt().match(/\(journal:([^)]+)\)/)[1]]);
    await harness.finish('task', UNDECIDED);
    await reload();
    report('update', 'rolled_back');
    await harness.tick();
    assert.deepEqual([turns(), harness.pool.calls.length, queued().length], [2, 0, 0]);
  });

  for (let peer of ['paused', 'deferred', 'already notified']) {
    it(`restores the initiating armed turn once after rollback when another card is ${peer}`, async () => {
      harness.service.updateWorkflowBoard({ patch: { mode: 'armed' }, actor: 'test', reason: 'Armed pickup' });
      apply('update');
      await harness.finish('task', UNDECIDED);
      let queuedPeer = peer !== 'already notified';
      let notBefore = peer === 'deferred' ? Date.now() + 86_400_000 : null;
      if (queuedPeer) {
        let other = harness.readyCard('other', { projectId: null, metadata: { mainRequest: true } });
        let entry = harness.service.enqueueWorkItem(harness.service.ensureBoard(), other, { notBefore });
        assert.equal(entry.ok, true);
        if (peer === 'paused') harness.patchCard('other', { recoveryFlags: ['blocked'] });
      }
      let { dir } = harness;
      let previous = 'b'.repeat(40);
      await reload();
      writeDurable(handoverFile(dir), {
        id: CHANGE, phase: 'rolled_back', authorization: { cardId: TARGET, commit: COMMIT },
        stateDir: dir, previousCommit: previous, commit: COMMIT, fromGeneration: 1, generation: 3,
        reason: 'Unhealthy candidate',
      });
      let wakes = 0;
      let notify = (commit, generation) => createChangeResults({
        stateDir: dir,
        stateGraph: harness.sg,
        claimed: () => /** @type {any} */ ({ commit, generation, activationId: CHANGE }),
        wake: () => { wakes++; },
      }).report();
      notify(previous, 2);
      notify(COMMIT, 3);
      await harness.tick();
      assert.deepEqual([wakes, turns()], [0, 1]);
      notify(previous, 3);
      notify(previous, 3);
      if (!queuedPeer) {
        await harness.task('other');
        await harness.finish('other', UNDECIDED);
        assert.deepEqual(harness.service.orchestration.inboxes.pending('main'), []);
        let expires = harness.clock.value + 60_000;
        record('workflowLeases', { id: 'task', cardId: 'task', leaseOwner: 'other', leaseExpiresAt: expires });
        await harness.tick();
        assert.equal(turns(), 1);
        assert.equal(queued().length, 0);
        harness.clock.value = expires + 1;
      }
      await harness.tick();
      assert.deepEqual([wakes, turns()], [1, 2]);
      assert.equal(harness.runOf('task').launch.trigger, 'runtime');
      assert.equal(prompt().split(CHANGE).length, 2);
      assert.match(prompt(), /rolled_back/);
      assert.match(prompt(), /Unhealthy candidate/);
      await harness.finish('task', UNDECIDED);
      await reload();
      notify(previous, 3);
      await harness.tick();
      assert.deepEqual([wakes, turns(), harness.pool.calls.length], [1, 2, 0]);
      assert.equal(harness.sg.get(`${MAIN_RIGHTS_STATE_PATH}/${CHANGE}`).failed, true);
      if (queuedPeer) {
        let entries = Object.values(harness.sg.get('workflowQueueEntries'));
        assert.deepEqual(entries.map(entry => [entry.cardId, entry.notBefore]), [['other', notBefore]]);
        assert.equal(harness.turns('other').length, 0);
        if (peer === 'paused') assert.ok(harness.card('other').recoveryFlags.includes('blocked'));
      }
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

  // The durable task left by load-reconcile when the backend died before a suspension receipt.
  async function loseDuringDrain({ drainId = `desktop-${CHANGE}`, runPatch = {}, taskPatch = {}, held = false } = {}) {
    let run = harness.runOf('task');
    let [id] = run.taskIds;
    harness.sg.merge(`workflowRuns/${run.id}`, {
      suspension: { drainId, requestedAt: harness.clock.value, taskIds: [id] }, ...runPatch,
    });
    let task = {
      status: 'lost', completedAt: harness.clock.value, continuity: { outcome: 'lost', at: harness.clock.value },
      pid: 2_147_483_647, workflowRunId: run.id, workflowCardId: run.cardId, chatId: run.sessionChatId,
      error: 'Server restarted', events: [], ...taskPatch,
    };
    harness.sg.commit([{ op: 'set', path: `tasks/${id}`, value: task }], 'test');
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id });
    assert.deepEqual([harness.runOf('task').status, block()], held ? ['running', undefined] : ['error', 'run_recovery']);
    return run;
  }

  for (let [mode, right, phase] of [['armed', 'update', 'cancelled'], ['autonomous', 'restart', 'failed']]) {
    it(`delivers the interrupted ${right} once after a crash during drain on an ${mode} board`, async () => {
      harness.service.updateWorkflowBoard({ patch: { mode }, actor: 'test', reason: 'pickup' });
      apply(right);
      let drainId = `${right === 'update' ? 'desktop' : 'restart'}-${CHANGE}`;
      let notify = () => report(right, phase, { interruptedDrainId: drainId });
      if (mode === 'armed') notify();
      let lost = await loseDuringDrain({ drainId });
      if (mode === 'autonomous') {
        await harness.tick();
        assert.deepEqual([turns(), block()], [1, 'run_recovery'], 'no wake on loss alone');
        notify();
      }
      harness.patchCard('task', { recoveryFlags: ['blocked'] });
      await reload();
      await harness.tick();
      assert.deepEqual([turns(), block()], [1, 'run_recovery'], 'respect a pause across restart');
      harness.patchCard('task', { recoveryFlags: [] });
      await harness.tick();
      let next = harness.runOf('task');
      assert.deepEqual([turns(), block(), next.sessionChatId], [2, undefined, lost.sessionChatId]);
      assert.equal(harness.sg.get(`workflowRuns/${lost.id}`).status, 'error');
      assert.equal(next.runtimeResultIds.length, 1);
      assert.equal(prompt().split('\n').filter(line => line.includes(`${CHANGE}: ${phase}`)).length, 1);
      await harness.finish('task', UNDECIDED);
      await reload();
      notify();
      await harness.tick();
      assert.deepEqual([turns(), block(), queued().length], [2, 'undecided', 0]);
    });
  }

  for (let [name, patch] of [
    ['no suspension', { runPatch: { suspension: null } }],
    ['another drain', { drainId: 'desktop-previous' }],
    ['uncertain delivery', { runPatch: { deliveryUnknown: true } }],
    ['another conversation', { taskPatch: { chatId: 'other' } }],
    ['a different scope', { runPatch: { stageScopeRevision: 'other' } }],
    ['unverified loss', { taskPatch: { continuity: null } }],
  ]) {
    it(`preserves the MAIN stop for ${name} despite a cancelled update`, async () => {
      apply('update');
      await loseDuringDrain(patch);
      report('update', 'cancelled', { interruptedDrainId: `desktop-${CHANGE}` });
      await harness.tick();
      assert.deepEqual([turns(), block(), queued().length], [1, 'run_recovery', 0]);
    });
  }

  for (let [right, phase] of [['restart', 'done'], ['update', 'committed'], ['update', 'rolled_back']]) {
    for (let drained of [true, false]) {
      for (let early of [true, false]) {
        it(`tells a lost turn once that its ${right} is ${phase}, ${drained ? 'with' : 'without'} a drain, report ${early ? 'before' : 'after'} the loss`, async () => {
          apply(right);
          if (early) report(right, phase);
          await loseDuringDrain({
            drainId: `${right === 'update' ? 'desktop' : 'restart'}-${CHANGE}`,
            runPatch: drained ? {} : { suspension: null },
          });
          if (!early) {
            await harness.tick();
            assert.deepEqual([turns(), block()], [1, 'run_recovery'], 'the order is not repeated');
            report(right, phase);
          }
          await harness.tick();
          assert.deepEqual([turns(), block()], [2, undefined]);
          assert.equal(prompt().split('\n').filter(line => line.includes(`${CHANGE}: ${phase}`)).length, 1);
          assert.notEqual(harness.card('task').metadata.escalation?.kind, 'needs_human', 'the owner is not asked');
          await harness.finish('task', UNDECIDED);
          await reload();
          report(right, phase);
          await harness.tick();
          assert.deepEqual([turns(), block()], [2, 'undecided']);
        });
      }
    }
  }

  let toldOnce = () => {
    assert.deepEqual([turns(), block()], [2, undefined]);
    assert.equal(harness.pool.calls.filter(call => call.prompt.includes(`${CHANGE}: committed`)).length, 1);
    assert.notEqual(harness.card('task').metadata.escalation?.kind, 'needs_human', 'the owner is not asked');
  };

  it('tells a lost turn its result after the turn of another card on an armed board', async () => {
    harness.service.updateWorkflowBoard({ patch: { mode: 'armed' }, actor: 'test', reason: 'pickup' });
    apply('update');
    await loseDuringDrain();
    await harness.task('other');
    harness.service.replyToCard({ cardId: 'other', body: 'Start.' }, HUMAN);
    await harness.tick();
    assert.equal(harness.runOf('other')?.status, 'running');
    report('update', 'committed');
    await harness.tick();
    assert.deepEqual([turns(), block()], [1, undefined], 'the result waits for MAIN');
    await harness.finish('other', UNDECIDED);
    await harness.tick();
    await harness.tick();
    toldOnce();
  });

  for (let mode of ['paused', 'draining']) it(`tells a lost turn its result when the ${mode} board resumes`, async () => {
    apply('update');
    await loseDuringDrain();
    harness.service.updateWorkflowBoard({ patch: { mode }, actor: 'test', reason: 'pause' });
    report('update', 'committed');
    await harness.tick();
    assert.deepEqual([turns(), block()], [1, undefined]);
    harness.service.updateWorkflowBoard({ patch: { mode: 'autonomous' }, actor: 'test', reason: 'resume' });
    await harness.tick();
    toldOnce();
  });

  it('tells a lost turn its result also when the queue is drained before the next tick', async () => {
    apply('update');
    await loseDuringDrain();
    report('update', 'committed');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    await harness.tick();
    toldOnce();
  });

  for (let mode of ['autonomous', 'armed']) {
    for (let end of ['done', 'rejected', 'deleted']) {
      for (let first of ['result', 'dependency']) {
        it(`tells a lost turn on an ${mode} board its result with a dependency that is ${end}, ${first} first`, async () => {
          harness.service.updateWorkflowBoard({ patch: { mode: 'paused' }, actor: 'test', reason: 'setup' });
          await harness.service.createWorkItem({ id: 'dep', title: 'Dependency', columnId: 'backlog', autoOrchestrate: false });
          harness.patchCard('dep', { recoveryFlags: ['blocked'] });
          harness.service.updateWorkflowBoard({ patch: { mode }, actor: 'test', reason: 'pickup' });
          apply('update');
          harness.service.linkDependency({ cardId: 'task', dependsOn: ['dep'] }, HUMAN);
          await loseDuringDrain();
          let settle = () => (end === 'deleted'
            ? harness.sg.commit([{ op: 'delete', path: 'workflowCards/dep' }], 'test')
            : harness.patchCard('dep', { columnId: end, lifecycle: 'idle' }));
          let steps = [() => report('update', 'committed'), settle];
          if (first === 'dependency') steps.reverse();
          for (let step of steps) {
            step();
            await harness.tick();
            await harness.tick();
          }
          for (let hour = 0; hour < 30 && turns() < 2; hour++) {
            harness.clock.value += 3_600_000;
            await harness.tick();
          }
          toldOnce();
        });
      }
    }
  }

  for (let mode of ['autonomous', 'armed']) {
    for (let lost of [true, false]) {
      it(`tells a card on an ${mode} board its result when a blocker is removed after hours, turn ${lost ? 'lost' : 'ended'}`, async () => {
        harness.service.updateWorkflowBoard({ patch: { mode }, actor: 'test', reason: 'pickup' });
        apply('update');
        if (lost) await loseDuringDrain();
        else await harness.finish('task', UNDECIDED);
        harness.service.updateWorkItem({ cardId: 'task', patch: { blockers: ['Wait for the vendor'] } }, HUMAN);
        report('update', 'committed');
        for (let step = 0; step < 24; step++) {
          harness.clock.value += 1_800_000;
          await harness.tick();
        }
        assert.equal(turns(), 1);
        assert.notEqual(harness.card('task').metadata.escalation?.kind, 'needs_human', 'the blocker is no question');
        harness.service.updateWorkItem({ cardId: 'task', patch: { blockers: [] } }, HUMAN);
        await harness.tick();
        toldOnce();
      });
    }
  }

  it('keeps the stop for missing credits despite an effective change', async () => {
    apply('update');
    await loseDuringDrain();
    harness.patchCard('task', {}, {
      orchestratorBlock: {
        ...harness.card('task').metadata.orchestratorBlock,
        code: 'provider_credits',
      },
    });
    report('update', 'committed');
    await harness.tick();
    assert.deepEqual([turns(), block()], [1, 'run_recovery']);
  });

  for (let [name, pid] of [['a live worker', process.pid], ['an unknown worker', null]]) {
    it(`starts no turn beside ${name} despite a cancelled update`, async () => {
      apply('update');
      await loseDuringDrain({ taskPatch: { pid }, held: true });
      report('update', 'cancelled', { interruptedDrainId: `desktop-${CHANGE}` });
      await harness.tick();
      assert.deepEqual([turns(), harness.runOf('task').status, queued().length], [1, 'running', 0]);
    });
  }

  for (let [reason, right, details] of [
    ['a different operation', 'restart', { interruptedDrainId: `desktop-${CHANGE}` }],
    ['a foreign authorization', 'update', { interruptedDrainId: `desktop-${CHANGE}`, taskId: 'other' }],
    ['a withdrawal', 'update', {}],
    ['an expired drain', 'update', { interruptedDrainId: `desktop-${CHANGE}` }],
  ]) {
    it(`keeps the stop after ${reason} under the same id`, async () => {
      apply('update');
      if (reason === 'an expired drain') {
        harness.sg.commit([{ op: 'set', path: `runtimeContinuity/drains/desktop-${CHANGE}`, value: { outcome: 'deadline' } }], 'test');
      }
      await loseDuringDrain();
      report(right, right === 'restart' ? 'failed' : 'cancelled', details);
      await harness.tick();
      assert.deepEqual([turns(), block(), queued().length], [1, 'run_recovery', 0]);
    });
  }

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

  for (let [right, phase] of [['restart', 'done'], ['update', 'committed']]) {
    it(`records the result of the ${right} on a card that waits for another task and tells it when the wait ends`, async () => {
      await harness.service.createWorkItem({ ...item('other'), columnId: 'backlog' });
      apply(right);
      await harness.finish('task', 'WAIT_FOR: other | the check needs its result\nWORKFLOW_RESULT: completed');
      assert.deepEqual(harness.card('task').dependsOn.map(edge => edge.cardId), ['other']);
      report(right, phase);
      report(right, phase);
      await harness.tick();
      assert.equal(turns(), 1, 'the card waits as its own turn asked');
      let recorded = harness.service.listEvents({ cardId: 'task', eventTypes: ['notification'] })
        .filter(event => event.sideEffects.some(effect => effect.handoverId === CHANGE && effect.outcome === phase));
      assert.equal(recorded.length, 1, 'its history shows the result once');
      assert.equal(recorded[0].boardId, harness.card('task').boardId);
      assert.deepEqual(harness.service.listEvents({ cardId: TARGET, eventTypes: ['notification'] })
        .flatMap(event => event.sideEffects.map(effect => effect.channel)), ['runtime_notice'], 'the target card did not ask');

      await harness.closeDone('other');
      await harness.tick();
      assert.equal(turns(), 2);
      assert.equal(prompt().split('\n').filter(text => text.includes(CHANGE)).length, 1);
    });
  }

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
    assert.equal(harness.card('task').metadata.orchestratorTurn, undefined);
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
