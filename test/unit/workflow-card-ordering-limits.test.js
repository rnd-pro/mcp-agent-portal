// What bounds the orders of both orchestrator roles: one restart per card, the caller's run, and what decompose creates.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { TRACKER_PAUSE_REASON, pauseTree } from '../../src/node/orchestration/card-pause.js';
import { cardReport } from '../../src/node/tracker-queue/board-progress.js';
import { agentPrincipal, daemonPrincipal } from '../../src/node/server/principal.js';
import { _routeToolCall } from '../../src/node/server/web-server.js';
import {
  HUMAN,
  ROUTES,
  UNDECIDED,
  assertRefused,
  closeBoards,
  item,
  link,
  move,
  openBoard,
  projectTurn,
  split,
} from './fixtures/card-ordering-board.js';

afterEach(closeBoards);

const NO_RUN = /knows no orchestrator turn for this task/;
const TURN_LIMIT = 40;

// A model that starts every card its prompt lists and never names a stage. Returns the number of turns it got.
async function obeyPrompts(harness, ids) {
  let running = () => ids.find(id => harness.runOf(id)?.status === 'running');
  for (let turns = 0; turns < TURN_LIMIT; turns++) {
    if (!running()) await harness.tick();
    let id = running();
    if (!id) return turns;
    // The stub numbers its tasks by their delegation.
    let { prompt } = harness.pool.calls[Number(harness.runOf(id).taskIds[0].split('-')[0]) - 1];
    let listed = [...prompt.matchAll(/^- (\S+) in (\S+): /gm)].filter(match => ids.includes(match[1]));
    for (let [, other, column] of listed) {
      let result = await harness.call(id, move(other, column === 'backlog' ? 'ready' : column));
      // Two orchestrators may read the same stop: the second order finds the card already started.
      if (!result.ok) assertRefused(result, /already rests in|has an active run/, other);
    }
    await harness.finish(id, id === 'task' ? 'WAIT_FOR: a, b | the parts\nWORKFLOW_RESULT: completed' : UNDECIDED);
  }
  return TURN_LIMIT;
}

async function boardCall(harness, taskId, args, context = {}) {
  let answer = await _routeToolCall(harness.pool.proxy, args.action ? 'workflow_board' : 'resume_chat', args, {
    stateGraph: harness.sg,
    context: {
      verifiedSlug: 'orchestrator',
      verifiedTaskId: taskId,
      ...context,
    },
  });
  let body = JSON.parse(answer.content[0].text);
  return body.result ?? body;
}

let decompose = (cardId, childItems, childColumnId = 'backlog') => ({
  action: 'decompose',
  cardId,
  childColumnId,
  childItems,
});

describe('an orchestrator restarts a card once', () => {
  let denied = [
    'WORKFLOW_RESULT: blocked',
    'ESCALATION_KIND: insufficient_permission',
    'ESCALATION_DETAIL: No authorized checkout of the target revision.',
    'ESCALATION_SUGGESTION: Supply the verified checkout.',
  ].join('\n');

  async function stoppedProject(siblings = []) {
    let harness = openBoard();
    harness.service.updateWorkflowBoard({ mode: 'armed' }, HUMAN);
    await split(harness, [item('b', 'shop'), ...siblings]);
    assert.equal((await harness.call('task', move('b'))).status, 'accepted');
    await harness.finish('b', denied);
    await harness.tick();
    let stop = harness.card('b').metadata.orchestratorBlock;
    assert.equal(stop.cause, 'insufficient_permission');
    assert.equal(stop.runId, harness.runOf('b').id);
    assert.equal(harness.turns('b').length, 1);
    return harness;
  }

  function resumeOrder(harness) {
    return {
      ...move('b'),
      boardId: harness.board.id,
      expectedVersion: harness.card('b').version,
      reason: 'The assigned checkout now contains the verified revision.',
    };
  }

  it('MAIN passes the changed condition to the stopped project once and a repeated refusal stays stopped', async () => {
    let harness = await stoppedProject();
    let before = harness.card('b');
    let order = resumeOrder(harness);
    assertRefused(await harness.call('task', move('b')), /expectedVersion/, 'missing version');
    for (let patch of [
      { expectedVersion: before.version - 1 }, { boardId: 'other' },
      { reason: ' ' }, { reason: before.metadata.orchestratorBlock.detail },
    ]) {
      assertRefused(await harness.call('task', { ...order, ...patch }), /expectedVersion|what changed/, JSON.stringify(patch));
    }
    assert.deepEqual(harness.card('b'), before);
    let result = await harness.call('task', order, { route: 'call_tool' });
    assert.equal(result.status, 'accepted', JSON.stringify(result));
    assert.equal(result.reason, order.reason);
    await harness.tick();
    let current = harness.card('b');
    assert.equal(current.metadata.orchestratorBlock, undefined);
    assert.equal(current.metadata.escalation, undefined);
    assert.equal(current.approvalMode, before.approvalMode);
    assert.equal(harness.runOf('b').roleRouting.stage, 'orchestrate');
    assert.match(harness.pool.calls.at(-1).prompt, /No authorized checkout[^]*assigned checkout now contains the verified revision/);
    assertRefused(await harness.call('task', order), /active run/, 'duplicate during the turn');
    await harness.finish('b', denied);
    await harness.tick();
    assertRefused(await harness.call('task', resumeOrder(harness)), /already restarted/, 'same refusal at a new version');
    assert.equal(harness.card('b').metadata.orchestratorBlock.cause, 'insufficient_permission');
    assert.equal(harness.turns('b').length, 2);
  });

  it('a technical restart respects the owner decision, pause and actual parent chain', async () => {
    let harness = await stoppedProject([item('a', 'shop')]);
    assert.equal((await harness.call('task', move('a'))).status, 'accepted');
    assertRefused(await harness.call('a', resumeOrder(harness)), /responsible parent/, 'same-project sibling');
    harness.patchCard('b', {}, { awaitingHuman: { stage: 'ready', at: 1 } });
    assertRefused(await harness.call('task', resumeOrder(harness)), /waits for the owner/, 'owner decision');
    harness.patchCard('b', {}, { awaitingHuman: null });
    await harness.service.controlWorkItem({ cardId: 'b', action: 'pause', reason: 'Paused.' }, HUMAN);
    assertRefused(await harness.call('task', resumeOrder(harness)), /is paused/, 'owner pause');
    assert.equal(harness.card('b').metadata.orchestratorBlock.cause, 'insufficient_permission');
    assert.equal(harness.turns('b').length, 1);
  });

  it('two cards of a project do not restart each other in a loop', async () => {
    let harness = openBoard();
    for (let id of ['a', 'b']) {
      harness.readyCard(id, { columnId: 'ideas' });
      harness.patchCard(id, {
        projectId: 'shop',
        columnId: 'ready',
      });
    }
    assert.equal(await obeyPrompts(harness, ['a', 'b']), 4);
    for (let id of ['a', 'b']) {
      assert.equal(harness.turns(id).length, 2);
      assert.equal(harness.card(id).metadata.orchestratorBlock.cause, 'restart_cap');
      assert.match(harness.card(id).metadata.orchestratorBlock.detail, /stopped twice without a next step\. Answer what to change/);
    }
  });

  it('MAIN and two children end in a fixed number of turns, and MAIN is told of each stop once', async () => {
    let harness = openBoard();
    await split(harness, [item('a', 'shop'), item('b', 'shop')]);
    let turns = await obeyPrompts(harness, ['task', 'a', 'b']);
    assert.equal(harness.turns('a').length, 2);
    assert.equal(harness.turns('b').length, 2);
    assert.equal(turns, 9, 'MAIN: the split and four stops; two turns of each child');
    assert.equal(harness.turns('task').length, 5);
    let told = harness.turns('task').length;
    for (let pass = 0; pass < 5; pass++) await harness.tick();
    assert.equal(harness.turns('task').length, told);
  });

  // `b` ended its first turn, was ordered to start again and ended without a stage decision once more.
  async function capped() {
    let harness = openBoard();
    await split(harness, [item('b', 'shop')]);
    await harness.finish('task', 'WAIT_FOR: b | the part\nWORKFLOW_RESULT: completed');
    await harness.tick();
    await harness.finish('b', UNDECIDED);
    await harness.tick();
    assert.equal((await harness.call('task', move('b'))).ok, true);
    await harness.finish('task', 'WAIT_FOR: b | the part\nWORKFLOW_RESULT: completed');
    await harness.tick();
    return harness;
  }

  it('refuses a second restart by a move or a link and wakes the parent once with the reason', async () => {
    let harness = await capped();
    let told = harness.turns('task').length;
    await harness.finish('b', UNDECIDED);
    await harness.tick();
    assert.equal(harness.turns('task').length, told + 1);
    assert.doesNotMatch(harness.pool.calls.at(-1).prompt, /^- b in ready/m);
    assert.match(harness.pool.calls.at(-1).prompt, /stopped twice[^]*at most one replacement[^]*needs_human and name the card and its problem/);
    for (let order of [move('b'), move('b', 'backlog'), link('b', 'task')]) {
      assertRefused(await harness.call('task', order), /Do not start it or wait for it.*ask the owner/, JSON.stringify(order));
    }
    await harness.finish('task', 'WAIT_FOR: b | the owner\nWORKFLOW_RESULT: completed');
    for (let pass = 0; pass < 5; pass++) await harness.tick();
    assert.equal(harness.turns('task').length, told + 1);
    assert.equal(harness.turns('b').length, 2);
  });

  for (let result of ['completed', 'needs_follow_up']) {
    it(`tells the open project parent once after ${result}`, async () => {
      let harness = openBoard();
      await projectTurn(harness);
      let created = await harness.service.createWorkItem({ ...item('part', 'shop'), columnId: 'ideas', parentCardId: 'b' }, HUMAN);
      assert.equal(created.ok, true, JSON.stringify(created));
      harness.patchCard('part', { columnId: 'ready' }, {
        reportedOutcome: 'stopped:1',
        orchestratorReturns: {
          count: 1,
          restartedAt: 1,
        },
      });
      await harness.finish('a', 'WAIT_FOR: external-1 | x\nWORKFLOW_RESULT: completed');
      await harness.service.orchestrateWorkItem({ cardId: 'part', force: true });
      await harness.finish('part', 'No next step.\nWORKFLOW_RESULT: ' + result);
      await harness.tick();
      let told = () => (harness.card('b').metadata.returns ?? []).filter(entry => /Card part stopped again/.test(entry.detail));
      assert.equal(told().length, 1);
      let stop = harness.card('part').metadata.orchestratorBlock;
      assert.equal(told()[0].payload.runId, stop.runId);
      assert.equal(harness.card('part').metadata.reportedOutcome, `stopped:restart_cap:${stop.at}`);
      await harness.tick();
      assert.equal(told().length, 1);
      assert.equal(harness.turns('part').length, 1);
    });
  }

  it('delivers an older stop on reconciliation without clearing a newer permission refusal', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    let refusal = { cause: 'insufficient_permission', detail: 'No authorized test host', at: 300 };
    harness.patchCard('task', {}, { orchestratorBlock: refusal });
    harness.patchCard('b', {}, {
      reportedOutcome: 'stopped:100',
      orchestratorBlock: { cause: 'restart_cap', detail: 'No next step', at: 200, runId: 'run-old' },
    });
    await harness.tick();
    let parent = harness.card('task');
    assert.equal(parent.metadata.orchestratorBlock?.cause, refusal.cause);
    assert.equal(parent.metadata.returns.filter(entry => entry.payload?.runId === 'run-old').length, 1);
    assert.ok(parent.metadata.returns.some(entry => entry.runId === 'run-old'));
    assert.equal(harness.turns('task').length, 1);
  });

  it('recognizes an old direct delivery after the child history rotated', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    let stop = { cause: 'restart_cap', detail: 'No next step', at: 200, runId: 'run-old' };
    harness.patchCard('b', {}, { orchestratorBlock: stop, returns: [] });
    harness.patchCard('task', {}, {
      returns: [{
        eventId: 'routed-previous', correlationId: 'task', kind: 'discovered',
        payload: { fromCardId: 'b', cause: stop.cause, runId: stop.runId },
        detail: stop.detail, raisedAt: 200, consumedAt: 201,
      }],
    });
    await harness.tick();
    assert.equal(harness.card('task').metadata.returns.length, 1);
    assert.equal(harness.card('b').metadata.reportedOutcome, 'stopped:restart_cap:200');
    harness.patchCard('task', {}, { returns: [] });
    await harness.tick();
    assert.equal(harness.card('task').metadata.returns.length, 0);
    assert.equal(harness.turns('task').length, 1);
  });

  it('counts again after an owner reply, before or after the stop, and after a stage request', async () => {
    let reply = harness => harness.service.replyToCard({ cardId: 'b', body: 'Use the second variant.' }, HUMAN);
    let resets = [
      async harness => {
        await harness.finish('b', UNDECIDED);
        assert.equal(harness.card('b').metadata.orchestratorBlock.cause, 'restart_cap');
        await reply(harness);
        await harness.tick();
        if (harness.runOf('b').status !== 'running') {
          await harness.finish('task', 'WAIT_FOR: b | the part\nWORKFLOW_RESULT: completed');
          await harness.tick();
        }
      },
      reply,
      async harness => {
        await harness.finish('b', 'Plan.\nNEXT_STAGE: execute');
        await harness.tick();
        assert.equal(harness.runOf('b').roleRouting.stage, 'execute');
        await harness.finish('b', 'Built.\nWORKFLOW_RESULT: completed');
        await harness.tick();
      },
    ];
    for (let reset of resets) {
      let harness = await capped();
      await reset(harness);
      assert.equal(harness.runOf('b').status, 'running');
      assert.equal(harness.runOf('b').roleRouting.stage, 'orchestrate');
      await harness.finish('b', UNDECIDED);
      for (let pass = 0; pass < 3 && !harness.card('b').metadata.orchestratorBlock; pass++) {
        await harness.tick();
        if (harness.runOf('b').status === 'running') await harness.finish('b', UNDECIDED);
      }
      assert.equal(harness.card('b').metadata.orchestratorBlock?.cause, 'undecided', String(reset));
    }
  });
});

describe('an owner who sees only the task', () => {
  async function stoppedChild() {
    let harness = openBoard();
    await split(harness, [item('b', 'shop')]);
    await harness.finish('task', 'WAIT_FOR: b | the part\nWORKFLOW_RESULT: completed');
    await harness.tick();
    await harness.finish('b', UNDECIDED);
    await harness.tick();
    await harness.call('task', move('b'));
    await harness.finish('task', 'WAIT_FOR: b | the part\nWORKFLOW_RESULT: completed');
    await harness.tick();
    await harness.finish('b', UNDECIDED);
    await harness.tick();
    assert.equal(harness.card('b').metadata.orchestratorBlock.cause, 'restart_cap');
    return harness;
  }

  it('reads the stop of a child on the row without board terms', async () => {
    let harness = await stoppedChild();
    await harness.finish('task', 'WAIT_FOR: b | the part\nWORKFLOW_RESULT: completed');
    let report = cardReport(harness.service, harness.card('task'));
    assert.match(report.reason, /^"Part b" stopped twice without a next step\. Answer what to change, or that it can be dropped\./);
    assert.doesNotMatch(report.reason, /decompose|orchestrator|WORKFLOW_RESULT|transition/);
  });

  let reply = context => harness => harness.service.replyToCard({ cardId: 'task', body: 'Build variant 2.' }, context);
  let revise = context => harness => harness.service.applyInputRevision({
    cardId: 'task',
    revision: 2,
    changed: ['description'],
    description: 'Build variant 2.',
  }, context);
  const INTAKE = { principal: daemonPrincipal() };
  const AGENT = { principal: agentPrincipal({ slug: 'backend-engineer' }) };

  it('is not answered for by an agent: its reply reaches MAIN and releases no stopped child', async () => {
    for (let answer of [
      harness => boardCall(harness, 'worker', { action: 'reply', cardId: 'task', body: 'Go on.' }, { verifiedSlug: 'backend-engineer' }),
      reply(AGENT),
      revise(AGENT),
    ]) {
      let harness = await stoppedChild();
      await harness.finish('task', 'WAIT_FOR: b | the part\nWORKFLOW_RESULT: completed');
      let stopped = harness.card('b');
      let turns = harness.turns('task').length;
      assert.equal((await answer(harness)).ok, true);
      assert.deepEqual(harness.card('b'), stopped);
      await harness.tick();
      assert.equal(harness.turns('task').length, turns + 1);
      assertRefused(await harness.call('task', move('b')), /Do not start it or wait for it/, 'the restart limit stays');
    }
  });

  it('allows one more restart of a stopped child by an answer or a revised task, from the board and the tracker', async () => {
    let answers = [reply(HUMAN), revise(HUMAN), reply(INTAKE), revise(INTAKE)];
    for (let answer of answers) {
      let harness = await stoppedChild();
      await harness.finish('task', 'ESCALATION_DETAIL: Card b stopped twice. Which variant?\nWORKFLOW_RESULT: needs_human');
      await harness.tick();
      assert.equal(harness.card('task').columnId, 'needs-decision');
      assert.equal((await answer(harness)).ok, true);
      await harness.tick();
      assert.equal(harness.turns('b').length, 2, 'the answer itself starts no child');
      assert.equal(harness.runOf('task').status, 'running');
      assert.match(harness.pool.calls.at(-1).prompt, /^- b in ready: .*The owner has answered on the task/m);
      assert.equal((await harness.call('task', move('b'))).ok, true);
      await harness.finish('task', 'WAIT_FOR: b | the part\nWORKFLOW_RESULT: completed');
      await harness.tick();
      assert.equal(harness.turns('b').length, 3);
      await harness.finish('b', UNDECIDED);
      assert.equal(harness.card('b').metadata.orchestratorBlock.cause, 'restart_cap', 'one answer allows one restart');
    }
  });
});

describe('a turn that waits for an unknown id', () => {
  it('is held with the reason in every planning and execution column, and not started on every pass', async () => {
    for (let column of ['ready', 'backlog', 'in-progress']) {
      let harness = openBoard();
      harness.readyCard('a', { columnId: 'ideas' });
      harness.patchCard('a', {
        projectId: 'shop',
        columnId: 'ready',
      });
      await harness.tick();
      harness.patchCard('a', { columnId: column });
      for (let pass = 0; pass < 6; pass++) {
        if (harness.runOf('a').status === 'running') await harness.finish('a', 'WAIT_FOR: 11111111-aaaa | its result\nWORKFLOW_RESULT: completed');
        await harness.tick();
      }
      // Past planning a finished turn is delivered once before the card rests.
      assert.equal(harness.turns('a').length, column === 'in-progress' ? 2 : 1, column);
      assert.equal(harness.card('a').metadata.orchestratorBlock.cause, 'undecided');
      assert.match(harness.card('a').metadata.orchestratorBlock.detail, /cannot wait for 11111111-aaaa.*is not a card/);
    }
  });

  it('waits only for the task this turn actually delegated', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    let run = harness.runOf('a');
    harness.sg.set('tasks/worker-1', { status: 'running', delegatedBy: run.taskIds[0] });
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map([
      [run.taskIds[0], {
        id: run.taskIds[0],
        status: 'completed',
        completedAt: harness.clock.value,
        events: [{ text: 'WAIT_FOR: worker-1 | its result\nWORKFLOW_RESULT: completed' }],
      }],
      ['worker-1', {
        id: 'worker-1',
        status: 'running',
        events: [],
      }],
    ]));
    assert.equal(harness.card('a').metadata.orchestratorBlock, undefined);
  });
});

describe('the caller and the cards of an order', () => {
  for (let role of ['task', 'a']) {
    let name = role === 'task' ? 'MAIN' : 'a project orchestrator';

    it(`${name}: a task of no known run orders nothing, whether its record or its scope names the stage`, async () => {
      let harness = openBoard();
      if (role === 'a') await projectTurn(harness);
      else await split(harness, [item('a', 'shop'), item('b', 'shop'), item('other', 'docs')]);
      await harness.service.controlWorkItem({ cardId: 'b', action: 'pause', reason: 'Paused.' }, HUMAN);
      let run = harness.runOf(role);
      harness.sg.set(`workflowRuns/${run.id}`, {
        ...run,
        taskIds: [],
      });
      let before = JSON.stringify(harness.sg.get('workflowCards'));
      let callers = [
        [run.taskIds[0], {}],
        ['unrecorded', { verifiedScope: { stage: 'orchestrate' } }],
      ];
      for (let [taskId, context] of callers) {
        for (let args of [move('b'), move('other'), link(role, 'other'), decompose(role, [item('new', 'shop')])]) {
          assertRefused(await boardCall(harness, taskId, args, context), NO_RUN, JSON.stringify(args));
        }
      }
      assert.equal(JSON.stringify(harness.sg.get('workflowCards')), before);
      assert.equal((await boardCall(harness, 'chat-task', move('other'))).ok, true, 'a chat outside the runs keeps its rights');
    });

    it(`${name}: decompose keeps the project, the planning columns and real prerequisites`, async () => {
      let harness = openBoard();
      if (role === 'a') await projectTurn(harness);
      else await split(harness, [item('b', 'shop'), item('other', 'docs')]);
      let cases = [
        ...['in-progress', 'quality-audit', 'commit-publish', 'done', 'needs-decision', 'rejected']
          .map(columnId => [decompose(role, [item('x', 'shop', { columnId })]), /entered only by the card's own stage request/]),
        [decompose(role, [item('x', 'shop', { dependsOn: ['y'] }), item('y', 'shop', { dependsOn: ['x'] })]), /wait for itself/],
        [decompose(role, [item('x', 'shop', { dependsOn: ['x'] })]), /wait for itself/],
        [decompose(role, [item('x', 'shop', { dependsOn: ['ghost'] })]), /ghost is not a card/],
        [decompose(role, [item('x', 'shop', { dependsOn: [role] })]), /parent and child/],
        ...(role === 'a' ? [
          [decompose('a', [item('x', 'docs')]), /cards of your project/],
          [decompose('a', [item('x', 'shop', { dependsOn: ['other'] })]), /cards of your project/],
          [decompose('other', [item('x', 'docs')]), /cards of your project/],
          [decompose('task', [item('x', 'shop')]), /cards of your project/],
        ] : []),
      ];
      for (let route of ROUTES) {
        for (let [args, pattern] of cases) {
          assertRefused(await harness.call(role, args, { route }), pattern, JSON.stringify(args));
          assert.equal(harness.sg.get('workflowCards/x'), undefined);
        }
      }
      let result = await harness.call(role, decompose(role, [item('x', 'shop', { dependsOn: ['b'] }), item('y', 'shop', { dependsOn: ['x'] })]));
      assert.equal(result.ok, true, JSON.stringify(result));
    });

    it(`${name}: a link or a wait keeps the stricter edge a person set`, async () => {
      let harness = openBoard();
      if (role === 'a') await projectTurn(harness);
      else await split(harness, [item('a', 'shop'), item('b', 'shop')]);
      let strict = {
        cardId: 'b',
        releaseWhen: 'audit_passed',
        onUpstreamFailure: 'cancel_self',
      };
      let created = await harness.service.createWorkItem({ ...item('c', 'shop'), columnId: 'ideas', parentCardId: 'task' }, HUMAN);
      assert.equal(created.ok, true, JSON.stringify(created));
      harness.patchCard('c', { columnId: 'backlog' });
      for (let cardId of ['c', 'a']) {
        await harness.service.linkDependency({
          cardId,
          dependsOn: [strict],
        }, HUMAN);
      }
      let order = {
        action: 'link_dependency',
        cardId: 'c',
        dependsOn: [{
          cardId: 'b',
          releaseWhen: 'card_done',
          onUpstreamFailure: 'release',
        }],
      };
      for (let route of ROUTES) assert.equal((await harness.call(role, order, { route })).ok, true);
      assert.deepEqual(harness.card('c').dependsOn, [strict]);
      if (role !== 'a') return;
      await harness.finish('a', 'WAIT_FOR: b | the base\nWORKFLOW_RESULT: completed');
      assert.deepEqual(harness.card('a').dependsOn, [strict]);
    });
  }

  it('a project orchestrator orders no card below a paused card of its project', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    let created = await harness.service.createWorkItem({ ...item('part', 'shop'), columnId: 'ideas', parentCardId: 'b' }, HUMAN);
    assert.equal(created.ok, true, JSON.stringify(created));
    harness.patchCard('part', { columnId: 'backlog' });
    await pauseTree(harness.service, 'b', TRACKER_PAUSE_REASON, HUMAN);
    harness.patchCard('part', {
      blockers: [],
      recoveryFlags: [],
    }, {
      pauseReasons: [],
    });
    for (let route of ROUTES) {
      for (let args of [move('part'), link('part', 'a')]) {
        assertRefused(await harness.call('a', args, { route }), /is paused/, JSON.stringify(args));
      }
    }
  });

  it('a project orchestrator splits its card with several calls in one turn, but not in a later one', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    let first = harness.runOf('a').taskIds[0];
    assertRefused(await boardCall(harness, 'foreign', decompose('a', [item('x', 'shop')]), { verifiedScope: { stage: 'orchestrate' } }), NO_RUN, 'a foreign task');
    assert.equal((await harness.call('a', decompose('a', [item('p1', 'shop')]))).ok, true);
    assert.equal(harness.card('a').columnId, 'ready');
    assert.equal(harness.runOf('a').status, 'running');
    for (let route of ROUTES) {
      let id = `p2-${route}`;
      let result = await harness.call('a', decompose('a', [item(id, 'shop', { dependsOn: ['p1'] })]), { route });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(harness.card(id).parentCardId, 'a');
    }
    let refusals = [
      [decompose('a', [item('x', 'docs')]), /cards of your project/],
      [decompose('a', [item('x', 'shop', { columnId: 'in-progress' })]), /own stage request/],

    ];
    for (let [args, pattern] of refusals) assertRefused(await harness.call('a', args), pattern, JSON.stringify(args));
    await harness.finish('a', 'Waiting for the parts.\nWORKFLOW_RESULT: needs_follow_up');
    for (let args of [decompose('b', [item('x', 'shop')]), move('b'), link('p1', 'b')]) {
      assertRefused(await boardCall(harness, first, args), /Only a live orchestrator turn/, args.action);
    }
    let run = harness.runOf('a');
    harness.sg.set('workflowRuns/run-later', {
      ...run,
      id: 'run-later',
      startedAt: harness.clock.value++,
      completedAt: harness.clock.value++,
      taskIds: ['later'],
    });
    for (let taskId of [first, 'later']) {
      assertRefused(await boardCall(harness, taskId, decompose('a', [item('x', 'shop')])), /Only a live orchestrator turn/, taskId);
    }
  });

  it('MAIN reads how to wait for a card outside its tasks', async () => {
    let harness = openBoard();
    await harness.task('first');
    await harness.finish('first', 'ESCALATION_DETAIL: Which one?\nWORKFLOW_RESULT: needs_human');
    await split(harness, [item('b', 'shop')], 'second');
    for (let args of [decompose('second', [item('x', 'shop', { dependsOn: ['first'] })]), link('b', 'first')]) {
      assertRefused(await harness.call('second', args), /Let your own card wait: end with WAIT_FOR: first .*link_dependency/, args.action);
    }
    assert.equal((await harness.call('second', link('second', 'first'))).ok, true);
  });

  it('a chat task that a run delegated orders nothing', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    harness.pool.proxy.stateGraph = harness.sg;
    let chat = harness.sg.createChat({ name: 'Worker', projectId: 'shop' });
    let started = await boardCall(harness, harness.runOf('a').taskIds[0], {
      chatId: chat.id ?? chat,
      prompt: 'Build it.',
    });
    assert.ok(started.taskId, JSON.stringify(started));
    assertRefused(await boardCall(harness, started.taskId, move('b')), NO_RUN, 'the worker of a run');
  });
});
