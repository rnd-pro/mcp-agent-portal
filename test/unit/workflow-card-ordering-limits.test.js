// What bounds the orders of both orchestrator roles: one restart per card, the caller's run, and what decompose creates.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { TRACKER_PAUSE_REASON, pauseTree } from '../../src/node/orchestration/card-pause.js';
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
      assert.match(harness.card(id).metadata.orchestratorBlock.detail, /again after an ordered restart.*ask the owner/);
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
    assert.match(harness.pool.calls.at(-1).prompt, /again after an ordered restart/);
    for (let order of [move('b'), move('b', 'backlog'), link('b', 'task')]) {
      assertRefused(await harness.call('task', order), /No orchestrator restarts this card/, JSON.stringify(order));
    }
    await harness.finish('task', 'WAIT_FOR: b | the owner\nWORKFLOW_RESULT: completed');
    for (let pass = 0; pass < 5; pass++) await harness.tick();
    assert.equal(harness.turns('task').length, told + 1);
    assert.equal(harness.turns('b').length, 2);
  });

  it('tells the open parent card of a project once', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    let created = await harness.service.createWorkItem({ ...item('part', 'shop'), columnId: 'ideas', parentCardId: 'b' }, HUMAN);
    assert.equal(created.ok, true, JSON.stringify(created));
    harness.patchCard('part', { columnId: 'ready' }, {
      orchestratorReturns: {
        count: 1,
        restartedAt: 1,
      },
    });
    await harness.finish('a', 'WAIT_FOR: external-1 | x\nWORKFLOW_RESULT: completed');
    await harness.service.orchestrateWorkItem({ cardId: 'part', force: true });
    await harness.finish('part', UNDECIDED);
    let told = () => harness.card('b').metadata.returns.filter(entry => /Card part ended its turn .* again/.test(entry.detail));
    assert.equal(told().length, 1);
    await harness.tick();
    assert.equal(told().length, 1);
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
