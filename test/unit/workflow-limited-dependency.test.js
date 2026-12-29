// A card its provider limited waits for the reset: it has not failed for the cards that depend on it, and waiting spends no attempt.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { cardReport } from '../../src/node/tracker-queue/board-progress.js';
import { HUMAN, closeBoards, item, openBoard, split } from './fixtures/card-ordering-board.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

afterEach(closeBoards);

// Card `c` waits for the running card `b`. The provider of `b` refuses its starts until `limitedUntil`, like Agent Pool.
async function limitedBoard() {
  let harness = openBoard();
  let { service, clock, pool, board } = harness;
  let limitedUntil = 0;
  let request = pool.proxy.requestFromChild;
  await split(harness, [item('b', 'shop'), item('c', 'docs')]);
  assert.equal(service.linkDependency({ cardId: 'c', dependsOn: [{ cardId: 'b' }] }, HUMAN).ok, true);
  await harness.finish('task', 'WAIT_FOR: b | parts\nWORKFLOW_RESULT: completed');
  await harness.tick();
  assert.equal(harness.runOf('b').status, 'running');
  let chatId = harness.card('b').entityRefs.chatId;
  pool.proxy.requestFromChild = async (server, method, params, timeout) => {
    if (params?.name !== 'delegate_task' || params.arguments.chat_id !== chatId || clock.value >= limitedUntil) {
      return request(server, method, params, timeout);
    }
    let message = 'Provider "claude" quota window is used up';
    return {
      isError: true,
      content: [{ type: 'text', text: message }],
      structuredContent: { admission: { notStarted: true, reason: 'quota', message, until: limitedUntil } },
    };
  };
  // Live tasks report progress, so the watchdog leaves them alone while the clock moves on.
  let reconcile = service.reconcileWorkflowRuntimeTasks;
  service.reconcileWorkflowRuntimeTasks = (args, tasks, ...rest) => {
    for (let task of tasks.values()) if (task.status === 'running') task.updatedAt = task.lastEventAt = clock.value;
    return reconcile(args, tasks, ...rest);
  };
  return {
    ...harness,
    async fail(task) {
      let [id] = harness.runOf('b').taskIds;
      await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, new Map([[id, {
        id, status: 'error', completedAt: clock.value, events: [], ...task,
      }]]));
    },
    async limit(duration) {
      limitedUntil = clock.value + duration;
      await this.fail({ error: "You've hit your session limit", providerLimit: { until: limitedUntil } });
    },
    async pass(duration, step = 15 * MINUTE) {
      for (let end = clock.value + duration; clock.value < end;) {
        clock.value = Math.min(end, clock.value + step);
        await harness.tick();
      }
    },
  };
}

function assertWaits(board) {
  assert.equal(board.card('c').lifecycle, 'blocked');
  assert.equal(board.card('c').metadata.escalation, undefined);
  assert.equal(board.turns('c').length, 0);
}

// Both cards are below the open task, whose session decides about `b` for `c` as well: `c` starts no turn of its own.
async function assertTaskDecides(board) {
  await board.pass(2 * HOUR);
  assert.equal(board.turns('task').length, 2, 'the task reads the stop');
  assertWaits(board);
}

describe('a card its provider limited', () => {
  it('keeps its dependent waiting until it is done, and names the limit', async () => {
    let board = await limitedBoard();
    await board.limit(2 * HOUR);
    await board.pass(HOUR + 50 * MINUTE);
    assertWaits(board);
    assert.equal(board.turns('b').length, 1, 'nothing started during the wait');
    assert.match(board.service.cardWaiting('c').message, /^Part b: Provider "claude" quota window is used up$/);
    let report = cardReport(board.service, board.card('c'));
    assert.match(report.stage, /^Waiting: dependency on Part b \(Claude limit, resets .*\d\d:\d\d\)$/);

    await board.pass(HOUR);
    assert.equal(board.runOf('b').status, 'running');
    assert.equal(board.turns('b').length, 2);
    assertWaits(board);

    await board.closeDone('b');
    await board.pass(10 * MINUTE);
    assert.equal(board.turns('c').length, 1);
    assert.equal(board.runOf('c').status, 'running');
  });

  it('reports only outstanding prerequisites, excluding a released provider limit and satisfied signals', async () => {
    let board = await limitedBoard();
    let { service, sg } = board;
    await board.limit(2 * HOUR);
    await board.pass(12 * MINUTE, 6 * MINUTE);
    for (let id of ['checked', 'finished', 'pending']) {
      service.createOrUpdateCard({ ...item(id, 'docs'), columnId: 'ideas', actor: 'test' });
    }
    sg.set('workflowChecks/checked', { checks: { audit: true } }, 'test');
    sg.set('workflowRuns/result', { id: 'result', cardId: 'finished', status: 'completed', startedAt: 1, completedAt: 2 }, 'test');
    board.patchCard('c', { dependsOn: [
      { cardId: 'b', onUpstreamFailure: 'release' },
      { cardId: 'finished', releaseWhen: 'run_success' },
      { cardId: 'checked', releaseWhen: 'audit_passed' },
      { cardId: 'pending' },
    ] }, { dependencyBlock: { blockedAt: board.clock.value, releasedEdges: ['b'] } });
    let waiting = service.cardWaiting('c');
    assert.deepEqual(waiting.targets, ['pending']);
    assert.equal(waiting.message, undefined);
    assert.equal(waiting.nextAction, 'Resume on release of pending.');
    assert.match(cardReport(service, board.card('c')).reason, /^dependency on Part pending\. Board resumes/);
    assertWaits(board);
  });

  it('redacts a refused start in the short stage and full note for both the source and its dependent', () => {
    let { service, board, readyCard, card, patchCard } = openBoard();
    let source = readyCard('source', { title: 'Build /home/example/worker' });
    service.enqueueWorkItem(board, source, {
      capacityWait: { reason: 'start_failed', message: 'Launch denied Bearer sample-value', since: 100, retryAt: 50_000 },
    });
    readyCard('follower');
    patchCard('follower', { lifecycle: 'blocked', dependsOn: [{ cardId: source.id }] });
    for (let id of [source.id, 'follower']) {
      let report = cardReport(service, card(id));
      for (let text of [report.stage, report.reason]) {
        assert.match(text, /Launch denied.*Next try .*\d\d:\d\d/);
        assert.doesNotMatch(text, /sample-value|example\/worker/);
      }
    }
  });

  it('does not count a limit of days towards the time a dependent may wait', async () => {
    let board = await limitedBoard();
    let { since } = board.service.cardWaiting('c');
    await board.limit(60 * HOUR);
    await board.pass(62 * HOUR, 2 * HOUR);
    let due = board.service.cardWaiting('c').dueAt;
    assert.equal(board.service.cardWaiting('c').since, since);
    assert.ok(Math.abs(due - since - 84 * HOUR) < MINUTE);
    assert.equal(board.runOf('b').status, 'running');
    assertWaits(board);

    await board.fail({ status: 'done', result: 'WORKFLOW_RESULT: completed' });
    await board.pass(2 * MINUTE, MINUTE);
    assert.equal(board.turns('b').some(run => run.status === 'completed'), true);
    assert.equal(board.runOf('b').providerLimit ?? null, null);
    assert.notEqual(board.card('b').lifecycle, 'done');
    assertWaits(board);

    await board.pass(due - board.clock.value - MINUTE, 2 * HOUR);
    assertWaits(board);
    await board.pass(2 * MINUTE);
    assertWaits(board);
  });

  it('keeps its dependent waiting while the board is paused before the restart is queued', async () => {
    let board = await limitedBoard();
    let setMode = mode => board.service.updateWorkflowBoard({ patch: { mode }, actor: 'test', reason: 'test' });
    let { mode } = board.service.ensureBoard(board.board.id);
    await board.limit(2 * HOUR);
    setMode('paused');
    await board.pass(3 * HOUR);
    assertWaits(board);
    assert.equal(board.turns('b').length, 1);
    setMode(mode);
    await board.pass(15 * MINUTE, 5 * MINUTE);
    assert.equal(board.turns('b').length, 2);
    assertWaits(board);
  });

  it('reads the runs no more often for a board with blocked cards', async () => {
    let board = await limitedBoard();
    let { service, sg } = board;
    await board.limit(2 * HOUR);
    await board.pass(12 * MINUTE, 6 * MINUTE);
    let get = sg.get;
    let reads = () => {
      let count = 0;
      sg.get = function (path) {
        if (path === 'workflowRuns') count++;
        return get.call(this, path);
      };
      service.getBoardProjection({ boardId: board.board.id });
      sg.get = get;
      return count;
    };
    let blocked = reads();
    board.patchCard('c', { lifecycle: 'idle' });
    assert.equal(blocked, reads());
  });

  it('keeps its dependent waiting after its own time limit stopped the run: its orchestrator goes on', async () => {
    let board = await limitedBoard();
    await board.fail({
      error: 'The run was stopped at its 2400s ceiling after 2400s.',
      stopped: { reason: 'ceiling', limitSeconds: 2400, elapsedSeconds: 2400 },
    });
    await board.tick();
    assertWaits(board);
  });

  it('keeps its dependent waiting during the diagnosis of another failure, and leaves a stop to the task above both', async () => {
    let stopped = await limitedBoard();
    await stopped.fail({ error: 'claude reported extra usage: usage limit' });
    await stopped.tick();
    assert.equal(stopped.card('b').metadata.runRecovery.phase, 'diagnose');
    assertWaits(stopped);

    let again = await limitedBoard();
    await again.limit(HOUR);
    await again.pass(2 * HOUR);
    await again.fail({ error: 'SyntaxError' });
    await again.tick();
    assert.equal(again.card('b').metadata.runRecovery.phase, 'diagnose');
    assertWaits(again);

    let held = await limitedBoard();
    await held.limit(HOUR);
    await held.tick();
    assertWaits(held);
    held.patchCard('b', {}, { orchestratorBlock: { cause: 'return_cap', detail: 'Stopped', at: held.clock.value } });
    await held.tick();
    await assertTaskDecides(held);

    let manual = await limitedBoard();
    manual.service.updateWorkflowBoard({ patch: { automation: { recovery: 'manual' } }, actor: 'test', reason: 'test' });
    await manual.limit(HOUR);
    await manual.tick();
    await assertTaskDecides(manual);
  });

  it('leaves its dependent waiting when a person takes over its restart after the limit', async () => {
    let takeovers = {
      recovery: board => board.service.updateWorkflowBoard({ patch: { automation: { recovery: 'manual' } }, actor: 'test', reason: 'test' }),
      lane: board => board.patchCard('b', { columnId: 'needs-decision' }),
    };
    for (let [name, takeOver] of Object.entries(takeovers)) {
      let board = await limitedBoard();
      await board.limit(2 * HOUR);
      await board.pass(MINUTE);
      assertWaits(board);
      takeOver(board);
      await board.pass(4 * HOUR);
      assertWaits(board);
      assert.ok(board.card('task').metadata.escalation || board.turns('task').length > 1, name);
    }
  });

  // `c` depends on `x`, which failed, and then on `b`, whose run ended at the same time. Two passes follow.
  async function twoUpstreamsEnd(policy, limit) {
    let board = await limitedBoard();
    let { service, sg, clock } = board;
    service.createOrUpdateCard({ ...item('x', 'docs'), columnId: 'ideas', actor: 'test' });
    service.linkDependency({ cardId: 'c', dependsOn: [{ cardId: 'x', onUpstreamFailure: policy }] }, HUMAN);
    let edge = id => board.card('c').dependsOn.find(({ cardId }) => cardId === id);
    board.patchCard('c', { dependsOn: [edge('x'), edge('b')] });
    let ended = { ...board.runOf('b'), status: 'error', completedAt: clock.value };
    sg.commit([
      { op: 'set', path: `workflowRuns/${ended.id}`, value: { ...ended, providerLimit: limit ? { until: clock.value + limit } : null } },
      { op: 'set', path: 'workflowRuns/run-x', value: { ...ended, id: 'run-x', cardId: 'x', taskIds: [], providerLimit: null } },
    ], 'test');
    let events = () => Object.values(sg.get('workflowTransitions')).filter(({ cardId }) => cardId === 'c');
    let before = events().length;
    service.releaseDependencies(board.board.id);
    let first = board.card('c');
    clock.value += MINUTE;
    service.releaseDependencies(board.board.id);
    return { first, card: board.card('c'), events: events().slice(before) };
  }

  it('leaves the decision about another, failed upstream as it was made', async () => {
    let cancelled = await twoUpstreamsEnd('cancel_self', 6 * HOUR);
    assert.equal(cancelled.first.metadata.resolution?.status, 'cancelled');
    assert.equal(cancelled.events.length, 1);

    let returned = await twoUpstreamsEnd('block_and_escalate', 6 * HOUR);
    assert.match(returned.first.metadata.dependencyDecision?.detail ?? '', /Upstream dependency x/);
    assert.equal(returned.first.metadata.dependencyBlock, undefined);
    assert.equal(returned.events.length, 1);

    let released = await twoUpstreamsEnd('release', 6 * HOUR);
    assert.deepEqual(released.first.metadata.dependencyBlock.releasedEdges, ['x']);
    assert.ok(released.first.metadata.dependencyBlock.limitedMs > 0);
    assert.equal(released.card.lifecycle, 'blocked');
  });

  it('stays cancelled when a second upstream has failed too', async () => {
    let { card, events } = await twoUpstreamsEnd('cancel_self', 0);
    assert.equal(card.metadata.resolution?.status, 'cancelled');
    assert.equal(events.length, 1);
  });

  it('can be deleted while its restart is queued', async () => {
    let board = await limitedBoard();
    let { service } = board;
    service.createOrUpdateCard({ ...item('d', 'docs'), columnId: 'ideas', actor: 'test' });
    service.linkDependency({ cardId: 'c', dependsOn: [{ cardId: 'b', onUpstreamFailure: 'release' }, { cardId: 'd' }] }, HUMAN);
    await board.limit(2 * HOUR);
    await board.pass(12 * MINUTE, 6 * MINUTE);
    assert.match(service.cardWaiting('c').message, /^Part b:/);
    service.deleteWorkItem({ cardId: 'b' }, HUMAN);
    assert.equal(service.cardWaiting('c').message, undefined);
    service.getBoardProjection({ boardId: board.board.id });
    await board.tick();
    assertWaits(board);
  });

  it('names the limit of an upstream on another board', async () => {
    let board = await limitedBoard();
    let { service, sg } = board;
    await board.limit(2 * HOUR);
    await board.pass(12 * MINUTE, 6 * MINUTE);
    let other = service.ensureBoard('other', { spec: board.board }).id;
    let entry = service.listQueueEntries(board.board.id).find(({ cardId }) => cardId === 'b');
    board.patchCard('b', { boardId: other });
    sg.commit([{ op: 'set', path: `workflowQueueEntries/${entry.admissionId}`, value: { ...entry, boardId: other } }], 'test');
    assert.match(service.cardWaiting('c').message ?? '', /^Part b: Provider "claude" quota window is used up$/);
  });

  it('spends no attempt on limits in a row', async () => {
    let board = await limitedBoard();
    for (let count = 1; count <= 8; count++) {
      await board.limit(2 * HOUR);
      await board.pass(3 * HOUR + 10 * MINUTE);
      assert.equal(board.card('b').metadata.orchestratorBlock, undefined);
      assert.equal(board.runOf('b').status, 'running', `after limit ${count}`);
      assert.equal(board.turns('b').length, count + 1);
    }
    assertWaits(board);
  });

  it('starts after an owner pause longer than the limit, and not during it', async () => {
    let board = await limitedBoard();
    await board.limit(10 * HOUR);
    await board.pass(2 * MINUTE);
    await board.service.controlWorkItem({ cardId: 'b', action: 'pause', reason: 'Paused' }, HUMAN);
    await board.pass(11 * HOUR, 30 * MINUTE);
    assert.equal(board.turns('b').length, 1);
    board.service.resumeWorkItem({ cardId: 'b' }, HUMAN);
    // The pause kept the return unread, so it is counted from here.
    await board.pass(20 * MINUTE);
    assert.equal(board.turns('b').length, 2);
    assert.equal(board.runOf('b').status, 'running');
    assertWaits(board);
  });
});
