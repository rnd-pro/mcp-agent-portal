// How a card that split its execution hears about its parts, and which parts it needs before it may close.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';

const AGENT = {
  principal: agentPrincipal({
    slug: 'orchestrator',
  }),
};
const HUMAN = {
  principal: humanPrincipal({
    source: 'test',
  }),
};
const HOUR = 3_600_000;
const TASK = 'tracker-t-1';
const WAITING = 'Split into parts.\nWORKFLOW_RESULT: needs_follow_up';

let harness;

afterEach(async () => {
  await harness.close();
  harness.remove();
});

async function open({ main = false } = {}) {
  let base = createTrackerHarness({
    rows: [
      {
        id: 'T-1',
        title: 'Plugin',
        description: 'Build the plugin.',
        status: 'new',
        project: 'shop',
      },
    ],
    autoStatuses: ['new'],
  });
  let { service, sg, clock } = base;
  useMainCoordinator(base, 'shop');
  if (!main) {
    service.updateWorkflowColumn({
      columnId: 'ready',
      patch: {
        automation: {
          coordinator: null,
        },
      },
    });
  }
  service.updateWorkflowBoard({
    patch: {
      mode: 'autonomous',
    },
    actor: 'test',
    reason: 'test',
  });
  harness = {
    ...base,
    card: id => service.getCard(id),
    turns: id => service.getRunsForCard(id),
    async tick() {
      let running = Object.values(sg.get('workflowRuns') ?? {}).filter(run => run.status === 'running');
      let tasks = new Map(running.flatMap(run => run.taskIds.map(id => [id, {
        id,
        status: 'running',
        pid: process.pid,
        startedAt: clock.value,
        events: [],
      }])));
      await service.reconcileWorkflowRuntimeTasks({ boardId: base.board.id }, tasks, { drive: true });
      await service.reconcileWorkflowEscalations({ boardId: base.board.id });
      await service.drainWorkflowQueue(base.board.id, {});
    },
    async split(cardId, ids, extra = {}) {
      return service.decomposeWorkItem({
        cardId,
        childItems: ids.map(id => ({
          id,
          title: `Part ${id}`,
          projectId: 'shop',
          owner: 'orchestrator',
          acceptanceCriteria: ['Done'],
        })),
        ...extra,
      }, AGENT);
    },
    // The part ends its turn, if it has one, and closes.
    async closePart(id, { column = 'done', audit = 'passed' } = {}) {
      let run = harness.runOf(id);
      let live = run?.status === 'running';
      let card = service.getCard(id);
      let at = clock.value++;
      sg.commit([
        {
          op: 'set',
          path: `workflowCards/${id}`,
          value: {
            ...card,
            columnId: column,
            lifecycle: 'idle',
            metadata: {
              ...card.metadata,
              enteredColumn: column,
              enteredColumnAt: at,
            },
            version: card.version + 1,
          },
        },
        { op: 'delete', path: `workflowLeases/${id}` },
        ...(live ? [{ op: 'set', path: `workflowRuns/${run.id}`, value: { ...run, status: 'completed', completedAt: at } }] : []),
        ...(audit ? [{ op: 'set', path: `workflowChecks/${id}`, value: { cardId: id, checks: { audit: { status: audit } } } }] : []),
      ], 'test');
    },
  };
  await base.poll();
  return harness;
}

// The task split into parts, and its turn ended.
async function splitTask(ids) {
  await open();
  await harness.tick();
  await harness.split(TASK, ids);
  await harness.finish(TASK, WAITING);
  await harness.tick();
}

let lastPrompt = () => harness.pool.calls.at(-1).prompt;

describe('a card that split its execution', () => {
  it('is woken once, with every outcome in the prompt and no complaint about its rest, after hours of work below it', async () => {
    await splitTask(['a', 'b']);
    await harness.closePart('a');
    await harness.closePart('b');
    harness.clock.value += 5 * HOUR;
    await harness.tick();
    await harness.tick();
    assert.equal(harness.turns(TASK).length, 2);
    for (let id of ['a', 'b']) assert.ok(lastPrompt().includes(`Card ${id} "Part ${id}" closed as done.`), id);
    assert.equal(harness.card(TASK).metadata.escalation, undefined);
  });

  it('hears of a delivered part when only stopped parts are left', async () => {
    await splitTask(['a', 'b']);
    let card = harness.card('b');
    harness.sg.set('workflowCards/b', {
      ...card,
      metadata: {
        ...card.metadata,
        orchestratorBlock: {
          cause: 'undecided',
          detail: 'No stage decision.',
          at: harness.clock.value,
        },
      },
    });
    await harness.closePart('a');
    await harness.tick();
    await harness.tick();
    let heard = harness.card(TASK).metadata.returns.map(item => item.detail ?? '');
    assert.ok(heard.some(detail => detail.includes('"Part b" stopped')));
    assert.ok(heard.some(detail => detail.includes('"Part a" closed as done')));
  });

  for (let [how, drop] of [
    ['rejected', () => harness.closePart('b', { column: 'rejected', audit: null })],
    ['deleted', () => harness.service.deleteWorkItem({ cardId: 'b', force: true }, HUMAN)],
  ]) {
    it(`goes on without a part that was ${how}`, async () => {
      await splitTask(['a', 'b']);
      await harness.closePart('a');
      await drop();
      await harness.tick();
      await harness.tick();
      assert.equal(harness.turns(TASK).length, 2);
      await harness.finish(TASK, 'Assemble the parts.\nNEXT_STAGE: execute');
      await harness.tick();
      assert.equal(harness.runOf(TASK).roleRouting.stage, 'execute');
    });
  }

  for (let column of ['done', 'rejected']) {
    it(`has one turn for the end of parts it named in WAIT_FOR, the last one ${column}`, async () => {
      await open();
      await harness.tick();
      await harness.split(TASK, ['a', 'b']);
      await harness.finish(TASK, 'WAIT_FOR: a, b | the parts\nWORKFLOW_RESULT: needs_follow_up');
      await harness.tick();
      await harness.closePart('a');
      await harness.tick();
      assert.equal(harness.turns(TASK).length, 1);
      await harness.closePart('b', {
        column,
        audit: column === 'done' ? 'passed' : null,
      });
      await harness.tick();
      await harness.tick();
      assert.equal(harness.turns(TASK).length, 2);
      await harness.finish(TASK, 'Assemble the parts.\nNEXT_STAGE: execute');
      await harness.tick();
      await harness.tick();
      assert.deepEqual(harness.turns(TASK).map(run => run.roleRouting.stage).sort(), ['execute', 'orchestrate', 'orchestrate']);
    });
  }

  it('is not split while its audit runs', async () => {
    await open();
    await harness.tick();
    let run = harness.runOf(TASK);
    harness.sg.set(`workflowRuns/${run.id}`, {
      ...run,
      roleRouting: {
        ...run.roleRouting,
        stage: 'audit',
      },
    });
    let result = await harness.split(TASK, ['late']);
    assert.equal(result.reason, 'audit_running');
    assert.equal(harness.sg.get('workflowCards/late'), undefined);
  });

  it('delivers to MAIN with its own audit although one of its parts was rejected', async () => {
    await open({ main: true });
    await harness.split(TASK, ['x'], { childColumnId: 'backlog' });
    await harness.finish(TASK, 'WAIT_FOR: x | the part\nWORKFLOW_RESULT: completed');
    let part = harness.card('x');
    harness.sg.set('workflowCards/x', {
      ...part,
      columnId: 'ready',
    });
    await harness.split('x', ['x1', 'x2'], { childColumnId: 'ready' });
    await harness.closePart('x1');
    await harness.closePart('x2', { column: 'rejected', audit: null });
    harness.clock.value += 1_000;
    await harness.closePart('x');
    await harness.tick();
    await harness.tick();
    await harness.finish(TASK, 'The plugin is in place.\nWORKFLOW_RESULT: completed');
    await harness.tick();
    assert.match(harness.card(TASK).metadata.awaitingAcceptance?.summary ?? '', /The plugin is in place/);
  });
});
