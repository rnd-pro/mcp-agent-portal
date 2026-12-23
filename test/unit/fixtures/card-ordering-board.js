// MAIN's tasks and project child cards on a test board, with board calls that pass the run guard of the calling turn.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { claudeRunGuard, decideToolUse } from '../../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import { humanPrincipal } from '../../../src/node/server/principal.js';
import { _routeToolCall } from '../../../src/node/server/web-server.js';
import { createBoardHarness } from './orchestration-board.js';

export const HUMAN = {
  principal: humanPrincipal({
    transport: {
      channel: 'loopback',
    },
    label: 'local-human',
  }),
};
const CONTRACT = {
  owner: 'orchestrator',
  acceptanceCriteria: ['Done'],
  domain: 'backend',
};
export const UNDECIDED = 'Nothing to start yet.\nWORKFLOW_RESULT: completed';
export const ROUTES = ['workflow_board', 'call_tool'];

let harnesses = [];

/** Close and remove every board of a finished test. */
export async function closeBoards() {
  let open = harnesses;
  harnesses = [];
  for (let harness of open) {
    await harness.close();
    harness.remove();
  }
}

/** End a board's process and keep its state for a board opened on the same directory. */
export async function stopBoard(harness) {
  await harness.close();
  harnesses = harnesses.filter(item => item.service !== harness.service);
}

export function openBoard(options = {}) {
  let harness = createBoardHarness(options);
  harnesses.push(harness);
  let { service, sg, pool, dir, clock, board } = harness;
  pool.proxy.workflowBoardService = service;
  if (!options.load) {
    for (let id of ['shop', 'docs']) {
      fs.mkdirSync(path.join(dir, id));
      sg.commit([
        {
          op: 'set',
          path: `projects/${id}`,
          value: {
            name: id,
            path: path.join(dir, id),
          },
        },
      ], 'test');
    }
    service.updateWorkflowColumn({
      columnId: 'ready',
      patch: {
        automation: {
          coordinator: 'main',
        },
      },
    });
    service.updateWorkflowBoard({
      patch: {
        mode: 'autonomous',
      },
      actor: 'test',
      reason: 'test',
    });
  }
  let card = id => service.getCard(id);
  let turns = id => service.getRunsForCard(id);

  function patchCard(id, patch, metadata = {}) {
    let current = card(id);
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...current,
          ...patch,
          metadata: {
            ...current.metadata,
            ...metadata,
          },
          version: current.version + 1,
        },
      },
    ], 'test');
  }

  return {
    ...harness,
    card,
    turns,
    patchCard,
    async task(id) {
      await service.createWorkItem({
        ...CONTRACT,
        id,
        title: `Task ${id}`,
        columnId: 'ready',
      });
      assert.equal(harness.runOf(id).projectOrchestrator, 'main');
    },
    // One pass of the board loop, repeated until nothing new starts.
    async tick() {
      for (let pass = 0; pass < 3; pass++) {
        let running = Object.values(sg.get('workflowRuns') ?? {}).filter(run => run.status === 'running');
        await service.reconcileWorkflowRuntimeTasks({
          boardId: board.id,
        }, new Map(running.flatMap(run => run.taskIds.map(id => [id, {
          id,
          status: 'running',
          events: [],
        }]))), {
          drive: true,
        });
        await service.reconcileWorkflowEscalations({
          boardId: board.id,
        });
        await service.drainWorkflowQueue(board.id, {});
      }
    },
    // The card closes with a passed audit; a turn still running on it ends first.
    async closeDone(id) {
      if (harness.runOf(id)?.status === 'running') await harness.finish(id, UNDECIDED);
      let at = clock.value++;
      patchCard(id, {
        columnId: 'done',
        lifecycle: 'idle',
      }, {
        enteredColumn: 'done',
        enteredColumnAt: at,
      });
      sg.commit([
        {
          op: 'set',
          path: `workflowChecks/${id}`,
          value: {
            cardId: id,
            checks: {
              audit: {
                status: 'passed',
              },
            },
          },
        },
      ], 'test');
    },
    // A board call of a card's newest run: its run guard first, then the board through the given route.
    async call(cardId, args, { route = 'workflow_board', stage = 'orchestrate' } = {}) {
      let run = harness.runOf(cardId);
      let input = route === 'call_tool' ? {
        name: 'workflow_board',
        arguments: args,
      } : args;
      let refusal = decideToolUse({
        tool_name: `mcp__agent-portal__${route}`,
        tool_input: input,
      }, claudeRunGuard({
        stage,
        workItemId: cardId,
        access: {
          enforced: false,
        },
        operations: null,
      }));
      if (refusal) return { ok: false, guard: refusal };
      let answer = await _routeToolCall(pool.proxy, route, input, {
        stateGraph: sg,
        context: {
          verifiedSlug: run.roleRouting.agent,
          verifiedTaskId: run.taskIds[0],
        },
      });
      return JSON.parse(answer.content[0].text).result;
    },
  };
}

export function item(id, projectId, extra = {}) {
  return {
    ...CONTRACT,
    id,
    title: `Part ${id}`,
    projectId,
    ...extra,
  };
}

// MAIN's task with child cards in Backlog, which the board has not picked up yet.
export async function split(harness, items, cardId = 'task') {
  await harness.task(cardId);
  let result = await harness.call(cardId, {
    action: 'decompose',
    cardId,
    childColumnId: 'backlog',
    childItems: items,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
}

export let link = (cardId, ...dependsOn) => ({
  action: 'link_dependency',
  cardId,
  dependsOn,
});
export let move = (cardId, toColumnId = 'ready') => ({
  action: 'transition',
  cardId,
  toColumnId,
});

export function assertRefused(result, pattern, message) {
  assert.equal(result.reason, 'card_ordering_refused', `${message}: ${JSON.stringify(result)}`);
  assert.match(result.detail, pattern, message);
}

// A project orchestrator turn on card `a`, with a sibling, a card of another project and MAIN's task above them.
export async function projectTurn(harness) {
  await split(harness, [item('a', 'shop'), item('b', 'shop'), item('other', 'docs')]);
  await harness.call('task', move('a'));
  await harness.finish('task', 'WAIT_FOR: a | the part\nWORKFLOW_RESULT: completed');
  assert.equal(harness.runOf('a').status, 'running');
  assert.notEqual(harness.runOf('a').projectOrchestrator, 'main');
}
