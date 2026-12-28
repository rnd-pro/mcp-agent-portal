// How MAIN and a project orchestrator order their cards on a board: real turns of both roles.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { signalDesktopHandover } from '../../src/node/orchestration/runtime-signals.js';
import { prepareOrchestratorTurn } from '../../src/node/orchestration/turn-context.js';
import { git, writeFiles } from '../setup/shared-copy-repo.js';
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
  stopBoard,
} from './fixtures/card-ordering-board.js';

afterEach(closeBoards);

describe('work that is on this machine only', () => {
  it('is named to the orchestrator of its project only, and a due push is retried on the tick', async () => {
    let harness = openBoard();
    let left = (cardId, projectId, state) => harness.sg.commit([{ op: 'set', path: `workflowBranchPushes/${cardId}`, value: {
      cardId, projectId, sha: 'a'.repeat(40), branch: 'agent-portal/x', path: harness.dir, repoRoot: harness.dir, submodules: [], state, code: 'remote_moved',
      reason: `${cardId} was not pushed`, attempts: 0, nextAt: 0, at: 1000,
    } }], 'test');
    left('earlier', 'shop', 'stopped');
    left('foreign', 'docs', 'stopped');
    let shop = path.join(harness.dir, 'shop');
    git(['init', '-q'], shop);
    writeFiles(shop, { 'draft.js': 'd\n' });
    await split(harness, [item('a', 'shop')]);
    assert.equal((await harness.call('task', move('a'))).status, 'accepted');
    await harness.tick();
    let { prompt } = harness.pool.calls.at(-1);
    assert.match(prompt, /- earlier, commit a{12} of 1970-01-01T00:00:01\.000Z: earlier was not pushed/);
    assert.doesNotMatch(prompt, /foreign was not pushed/);
    assert.match(prompt, /Uncommitted work of this project[^]*- main checkout: 1 changed files/);
    left('a', 'shop', 'due');
    await harness.service.reconcileTick.tickOnce();
    for (let tries = 0; harness.sg.get('workflowBranchPushes/a').state === 'due' && tries < 50; tries += 1) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(harness.sg.get('workflowBranchPushes/a').code, 'no_remote');
  });
});

describe('MAIN orders the cards below its tasks', () => {
  it('starts the second of two children in two projects only after the first is done, also across a restart', async () => {
    let harness = openBoard();
    await split(harness, [item('a', 'shop'), item('b', 'docs')]);
    assert.equal((await harness.call('task', link('b', 'a'))).ok, true);
    let moved = await harness.call('task', move('b'), { route: 'call_tool' });
    assert.equal(moved.card.lifecycle, 'blocked', JSON.stringify(moved));
    assert.equal((await harness.call('task', move('a'))).status, 'accepted');
    await harness.tick();
    assert.equal(harness.turns('a').length, 1);
    assert.equal(harness.turns('b').length, 0);
    await harness.closeDone('a');
    await stopBoard(harness);

    let restarted = openBoard({
      dir: harness.dir,
      load: true,
    });
    await restarted.tick();
    await restarted.tick();
    assert.equal(restarted.turns('b').length, 1);
    assert.equal(restarted.card('b').lifecycle, 'running');
  });

  it('reaches the children of another of its tasks, but not the task card or a card below no task', async () => {
    let harness = openBoard();
    await split(harness, [item('a', 'shop')], 'first');
    await harness.finish('first', 'WAIT_FOR: a | the part\nWORKFLOW_RESULT: completed');
    await split(harness, [item('b', 'docs')], 'second');
    harness.service.createOrUpdateCard({ ...item('loose', 'shop'), columnId: 'backlog' }, HUMAN);
    assert.equal((await harness.call('second', link('b', 'a'))).ok, true);
    assertRefused(await harness.call('second', move('first')), /below your global tasks/, 'another task card');
    assertRefused(await harness.call('second', move('loose')), /below your global tasks/, 'a card below no task');
    assertRefused(await harness.call('second', link('second', 'b')), /parent and child/, 'its own child as a prerequisite');
    assert.equal((await harness.call('second', link('second', 'first'))).ok, true, 'its own card waits for another task');
  });

  it('is woken for an undecided Backlog child after a handover and starts it without a person', async () => {
    let harness = openBoard();
    await split(harness, [item('a', 'shop'), item('b', 'docs')]);
    await harness.finish('task', 'WAIT_FOR: a, b | the parts\nWORKFLOW_RESULT: completed');
    await harness.tick();
    await harness.finish('b', UNDECIDED);
    await harness.closeDone('a');
    await harness.tick();
    // MAIN reads the stop but, as before this mechanism, cannot act on it.
    await harness.finish('task', 'WAIT_FOR: b | a person must move it\nWORKFLOW_RESULT: completed');
    await harness.tick();
    let stopped = harness.card('b');
    assert.equal(stopped.columnId, 'backlog');
    assert.equal(stopped.metadata.orchestratorBlock.cause, 'undecided');
    assert.deepEqual(stopped.dependsOn, []);
    let read = harness.turns('task').length;
    assert.equal(harness.runOf('task').status, 'completed');

    assert.equal(signalDesktopHandover(harness.sg, { id: 'handover-1', phase: 'committed' }), true);
    await harness.tick();
    assert.equal(harness.turns('task').length, read + 1, 'the handover wakes the parent task once');
    let prompt = harness.pool.calls.at(-1).prompt;
    assert.match(prompt, /stopped without a stage decision[^]*- b in backlog: Project orchestrator: No stage decision or actionable wait/);

    let started = harness.turns('b').length;
    assert.equal((await harness.call('task', move('b'))).status, 'accepted');
    await harness.finish('task', 'WAIT_FOR: b | the part\nWORKFLOW_RESULT: completed');
    await harness.tick();
    assert.equal(harness.turns('b').length, started + 1);
    assert.equal(harness.card('b').columnId, 'ready');
    assert.equal(harness.card('b').metadata.orchestratorBlock, undefined);
    await harness.finish('b', 'Plan.\nNEXT_STAGE: execute');
    await harness.tick();
    assert.deepEqual(harness.turns('b').map(run => run.roleRouting.stage).slice(-2), ['orchestrate', 'execute']);
    assert.equal(harness.turns('task').length, read + 1, 'MAIN is not woken again while the card works');
  });

  it('starts decomposed siblings one after another from one call, in Backlog and in ready', async () => {
    for (let childColumnId of ['backlog', 'ready']) {
      let harness = openBoard();
      await harness.task('task');
      let result = await harness.call('task', {
        action: 'decompose',
        cardId: 'task',
        childColumnId,
        childItems: [item('a', 'shop'), item('b', 'docs', { dependsOn: ['a'] }), item('c', 'shop', { dependsOn: ['b'] })],
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      await harness.finish('task', 'WAIT_FOR: a, b, c | the parts\nWORKFLOW_RESULT: completed');
      for (let [id, later] of [['a', ['b', 'c']], ['b', ['c']], ['c', []]]) {
        await harness.tick();
        assert.equal(harness.turns(id).length, 1, `${id} starts from ${childColumnId}`);
        assert.equal(harness.card(id).metadata.escalation, undefined, `${id} starts without an escalation`);
        for (let other of later) assert.equal(harness.turns(other).length, 0, `${other} waits for ${id}`);
        await harness.finish(id, 'WAIT_FOR: external-1 | the result\nWORKFLOW_RESULT: completed');
        await harness.closeDone(id);
      }
    }
  });

  it('is told that ordering its cards is its job', async () => {
    let harness = openBoard();
    await harness.task('task');
    let args = {
      prompt: 'Go on.',
    };
    prepareOrchestratorTurn({
      stateGraph: harness.sg,
      orchestration: harness.service.orchestration,
      chatId: harness.service.orchestration.main().chatId,
      args,
    });
    assert.match(args.system_prompt, /scheduling your cards is your job\. Never ask a person to move a card/);
    assert.doesNotMatch(args.system_prompt, /runId/);
  });
});

describe('a project orchestrator orders the cards of its project', () => {
  it('links and starts a sibling after its own card', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    assert.match(harness.pool.calls.at(-1).prompt, /Never ask a person to move a card[^]*cards of this project/);
    assert.equal((await harness.call('a', link('b', 'a'))).ok, true);
    assert.equal((await harness.call('a', move('b'), { route: 'call_tool' })).card.lifecycle, 'blocked');
    await harness.finish('a', 'WAIT_FOR: external-1 | the result\nWORKFLOW_RESULT: completed');
    await harness.tick();
    assert.equal(harness.turns('b').length, 0);
    await harness.closeDone('a');
    await harness.tick();
    assert.equal(harness.turns('b').length, 1);
  });

  it('is refused another project and MAIN\'s task, as the card and as the prerequisite', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    for (let route of ROUTES) {
      for (let args of [move('other'), move('task'), link('other', 'a'), link('task', 'a'), link('b', 'other')]) {
        let before = harness.card(args.cardId);
        assertRefused(await harness.call('a', args, { route }), /cards of your project.*MAIN orders work across projects/, JSON.stringify(args));
        assert.deepEqual(harness.card(args.cardId), before);
      }
      assertRefused(await harness.call('a', link('b', 'task'), { route }), /parent and child/, 'its parent as a prerequisite');
    }
  });

  it('waits for a sibling with its own card, and continues once when the sibling is done, also after a restart', async () => {
    for (let column of ['ready', 'backlog']) {
      let harness = openBoard();
      await split(harness, [item('b', 'shop')]);
      if (column === 'ready') await harness.call('task', move('b'));
      await harness.finish('task', 'WAIT_FOR: b | the part\nWORKFLOW_RESULT: completed');
      await harness.tick();
      let created = await harness.service.createWorkItem({ ...item('a', 'shop'), columnId: 'ideas', parentCardId: 'task' }, HUMAN);
      assert.equal(created.ok, true, JSON.stringify(created));
      assert.equal(harness.card('b').columnId, column);
      await harness.finish('b', 'WAIT_FOR: a | the base\nWORKFLOW_RESULT: completed');
      await harness.tick();
      assert.deepEqual(harness.card('b').dependsOn.map(dep => dep.cardId), ['a']);
      assert.equal(harness.card('b').lifecycle, 'blocked');
      assert.equal(harness.card('b').metadata.orchestratorBlock, undefined);
      assert.equal(harness.turns('b').length, 1);
      let version = harness.card('b').version;
      await harness.tick();
      assert.equal(harness.card('b').version, version, 'a waiting card is not rewritten');
      await harness.closeDone('a');
      await stopBoard(harness);

      let restarted = openBoard({
        dir: harness.dir,
        load: true,
      });
      await restarted.tick();
      await restarted.tick();
      assert.equal(restarted.turns('b').length, 2, `b continues from ${column}`);
      assert.equal(restarted.runOf('b').roleRouting.stage, 'orchestrate');
      assert.equal(restarted.card('b').metadata.escalation, undefined);
    }
  });

  it('links its own card during the turn, and continues when the prerequisite closed during the turn', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    assert.equal((await harness.call('a', link('a', 'b'))).ok, true);
    await harness.finish('a', UNDECIDED);
    assert.equal(harness.card('a').lifecycle, 'blocked');
    assert.equal(harness.card('a').metadata.orchestratorBlock, undefined);

    let late = openBoard();
    await projectTurn(late);
    await late.closeDone('b');
    await late.finish('a', 'WAIT_FOR: b | the base\nWORKFLOW_RESULT: completed');
    await late.tick();
    assert.equal(late.turns('a').length, 2);
  });

  it('holds a wait for a card it may not wait for, with the reason', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    await harness.finish('a', 'WAIT_FOR: other | the texts\nWORKFLOW_RESULT: completed');
    let hold = harness.card('a').metadata.orchestratorBlock;
    assert.equal(hold.cause, 'undecided');
    assert.match(hold.detail, /cannot wait for other.*MAIN orders work across projects/);
  });

  it('restarts an undecided sibling by a move, a link or, past planning, in its own column', async () => {
    let orders = [
      ['backlog', move('b')],
      ['backlog', link('b', 'a')],
      ['ready', move('b')],
      ['in-progress', move('b', 'in-progress')],
    ];
    for (let [column, order] of orders) {
      let harness = openBoard();
      await split(harness, [item('a', 'shop'), item('b', 'shop')]);
      if (column !== 'backlog') await harness.call('task', move('b'));
      await harness.finish('task', 'WAIT_FOR: a, b | the parts\nWORKFLOW_RESULT: completed');
      await harness.service.requestWorkflowTransition({ cardId: 'a', toColumnId: 'ready' }, HUMAN);
      for (let pass = 0; pass < 3 && !harness.turns('b').length; pass++) {
        await harness.tick();
        if (harness.runOf('a')?.status === 'running') await harness.finish('a', 'WAIT_FOR: external-1 | x\nWORKFLOW_RESULT: completed');
      }
      await harness.finish('b', UNDECIDED);
      if (column === 'in-progress') harness.patchCard('b', { columnId: column });
      assert.equal(harness.card('b').metadata.orchestratorBlock?.cause, 'undecided', column);
      await harness.tick();
      if (harness.runOf('task').status === 'running') await harness.finish('task', 'WAIT_FOR: b | x\nWORKFLOW_RESULT: completed');
      let before = harness.turns('b').length;
      if (harness.runOf('a')?.status !== 'running') {
        await harness.service.replyToCard({ cardId: 'a', body: 'Go on.' }, HUMAN);
        await harness.tick();
      }
      assert.match(harness.pool.calls.at(-1).prompt, new RegExp(`- b in ${column}: Project orchestrator: No stage decision`));
      if (column === 'in-progress') {
        assertRefused(await harness.call('a', move('b')), /Restart it with toColumnId in-progress/, 'a move past the gates');
      }
      let result = await harness.call('a', order);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(harness.card('b').metadata.orchestratorBlock, undefined);
      await harness.finish('a', 'WAIT_FOR: external-1 | x\nWORKFLOW_RESULT: completed');
      await harness.closeDone('a');
      await harness.tick();
      assert.equal(harness.turns('b').length, before + 1, JSON.stringify(order));
      assert.equal(harness.runOf('b').roleRouting.stage, 'orchestrate', 'a restart is an orchestrator turn');
      assert.equal(harness.card('b').metadata.escalation, undefined);
    }
  });
});
