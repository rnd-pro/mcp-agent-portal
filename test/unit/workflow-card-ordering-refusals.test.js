// What an orchestrator turn may not order, for both roles, directly and through the hub's call_tool.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { claudeRunGuard, decideToolUse } from '../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import { pauseTree, TRACKER_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';
import {
  HUMAN,
  ROUTES,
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

describe('orders that stay refused for both roles', () => {
  // The run that gives the order: MAIN's task turn or the project orchestrator's turn on `a`.
  for (let role of ['task', 'a']) {
    async function ordering() {
      let harness = openBoard();
      await split(harness, [item('a', 'shop'), item('b', 'shop')]);
      if (role === 'a') {
        await harness.call('task', move('a'));
        await harness.finish('task', 'WAIT_FOR: a | the part\nWORKFLOW_RESULT: completed');
      }
      return harness;
    }

    let cases = [
      ['a paused card', /is paused/, harness => harness.service.controlWorkItem({ cardId: 'b', action: 'pause', reason: 'Paused.' }, HUMAN)],
      ['a card that waits for the owner', /waits for the owner/, harness => harness.patchCard('b', {}, {
        awaitingHuman: {
          stage: 'backlog',
          action: 'scope',
          at: 1,
        },
      })],
      ['a card in the decision lane', /waits for the owner/, harness => harness.patchCard('b', { columnId: 'needs-decision' })],
      ['a card whose column belongs to a person', /waits for the owner/, harness => harness.service.updateWorkflowColumn({
        columnId: 'backlog',
        patch: {
          automation: {
            autoAdvance: false,
          },
        },
      })],
      ['a card with an active run', /has an active run/, harness => harness.sg.set('workflowRuns/run-b', {
        id: 'run-b',
        cardId: 'b',
        boardId: harness.board.id,
        status: 'running',
        taskIds: ['task-b'],
        startedAt: 1,
        roleRouting: {
          stage: 'orchestrate',
          agent: 'orchestrator',
        },
      })],
      ['a card in execution', /past planning/, harness => harness.patchCard('b', { columnId: 'in-progress' })],
      ['a card in its audit', /past planning/, harness => harness.patchCard('b', { columnId: 'quality-audit' })],
      ['a closed card', /past planning/, harness => harness.closeDone('b')],
    ];
    for (let [name, pattern, prepare] of cases) {
      it(`${role === 'task' ? 'MAIN' : 'a project orchestrator'}: ${name}`, async () => {
        let harness = await ordering();
        await prepare(harness);
        let before = harness.card('b');
        let checks = JSON.stringify(harness.sg.get('workflowChecks') ?? {});
        for (let route of ROUTES) {
          assertRefused(await harness.call(role, move('b'), { route }), pattern, `${name}, move`);
          assertRefused(await harness.call(role, link('b', 'a'), { route }), pattern, `${name}, link`);
        }
        assert.deepEqual(harness.card('b'), before);
        assert.equal(JSON.stringify(harness.sg.get('workflowChecks') ?? {}), checks);
      });
    }

    it(`${role === 'task' ? 'MAIN' : 'a project orchestrator'}: force and the stage, close and decision columns`, async () => {
      let harness = await ordering();
      for (let route of ROUTES) {
        for (let column of ['in-progress', 'quality-audit', 'commit-publish', 'done', 'needs-decision']) {
          assertRefused(await harness.call(role, move('b', column), { route }), /orchestrate column instead/, column);
        }
        assertRefused(await harness.call(role, move('b', 'rejected'), { route }), /Give a reason/, 'rejected without a reason');
        let forced = await harness.call(role, { ...move('b'), force: true }, { route });
        assert.match(forced.guard, /transition \(cardId, toColumnId\)/);
      }
      assert.equal(harness.card('b').columnId, 'backlog');
    });
  }

  it('a card below a task the owner paused in the tracker, or was asked about', async () => {
    let harness = openBoard();
    await split(harness, [item('a', 'shop'), item('b', 'shop')], 'first');
    await harness.finish('first', 'WAIT_FOR: a | the part\nWORKFLOW_RESULT: completed');
    await harness.task('second');
    harness.patchCard('first', { columnId: 'needs-decision' });
    assertRefused(await harness.call('second', move('b')), /Card first waits for the owner/, 'the owner was asked');
    harness.patchCard('first', { columnId: 'ready' });
    await pauseTree(harness.service, 'first', TRACKER_PAUSE_REASON, HUMAN);
    harness.patchCard('b', { blockers: [], recoveryFlags: [] }, { pauseReasons: [] });
    assertRefused(await harness.call('second', move('b')), /is paused/, 'a pause above the card');
  });

  it('a run of another stage, on the board; a consultation and a read-only run, already in the guard', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    for (let stage of ['execute', 'audit']) {
      harness.sg.merge(`workflowRuns/${harness.runOf('a').id}`, {
        roleRouting: {
          stage,
          agent: 'orchestrator',
        },
      });
      for (let route of ROUTES) {
        for (let args of [move('b'), link('b', 'a'), link('a', 'b')]) {
          assertRefused(await harness.call('a', args, { route, stage: 'execute' }), /Only a live orchestrator turn/, stage);
        }
      }
    }
    for (let options of [{ stage: 'audit', readOnly: true }, { stage: 'consult', readOnly: true, consultation: { mode: 'investigative', resources: [], root: harness.dir } }]) {
      let guard = {
        ...claudeRunGuard({
          stage: 'orchestrate',
          workItemId: 'a',
          access: {
            enforced: false,
          },
          operations: null,
        }),
        orchestrateOnly: false,
        ...options,
      };
      for (let route of ROUTES) {
        let input = route === 'call_tool' ? { name: 'workflow_board', arguments: move('b') } : move('b');
        assert.match(decideToolUse({ tool_name: `mcp__agent-portal__${route}`, tool_input: input }, guard), /read-only/, options.stage);
      }
    }
    assert.equal(harness.card('b').columnId, 'backlog');
  });
});
