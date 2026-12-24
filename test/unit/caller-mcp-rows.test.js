import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';

const CALLERS = Object.freeze({
  main: { type: 'agent_run', name: 'orchestrator', taskId: 'task-main', runId: 'run-main' },
  agent: { type: 'agent_run', name: 'backend-engineer', taskId: 'task-agent', runId: 'run-agent' },
  unidentified: { type: 'unidentified', name: 'unidentified', taskId: null, runId: null },
});

let harness;

beforeEach(() => {
  harness = createBoardHarness();
});

afterEach(async () => {
  await harness.close();
  harness.remove();
  harness = null;
});

function rows() {
  let all = [];
  for (let event of Object.values(harness.sg.get('workflowTransitions') || {})) {
    if (event?.eventType !== 'caller.action') continue;
    all.push(event.records?.[0] ?? event.sideEffects?.[0]);
  }
  return all.filter(row => row?.type === 'caller-action');
}

async function call(caller, args) {
  return handleWorkflowBoardTool(harness.pool.proxy, 'workflow_board', args, 'mcp', {
    stateGraph: harness.sg,
    context: { caller },
  });
}

async function oneRow(caller, args) {
  let before = rows().length;
  await call(caller, args);
  let added = rows().slice(before);
  assert.equal(added.length, 1, `expected one row, got ${added.length}`);
  return added[0];
}

describe('MCP policy and control requests leave one caller row each', () => {
  let cases = [
    ['update_column', { action: 'update_column', columnId: 'ready', patch: { automation: { approvalMode: 'plan' } } }],
    ['update_board', { action: 'update_board', patch: { mode: 'manual' } }],
    ['control_board', { action: 'control_board', control: 'drain' }],
    ['control_board', { action: 'control_board', control: 'stop' }],
  ];
  for (let [name, args] of cases) {
    for (let [label, caller] of Object.entries(CALLERS)) {
      it(`records ${name} ${args.control ?? ''} once for ${label}`.replace(/\s+/g, ' '), async () => {
        let row = await oneRow(caller, args);
        assert.equal(row.action, 'settings.write');
        assert.equal(row.caller.type, caller.type);
        assert.equal(row.caller.name, caller.name);
        assert.ok(['accepted', 'refused', 'failed'].includes(row.result));
        assert.equal(JSON.stringify(row).includes('mode'), false, 'the patch value stays out of the row');
      });
    }
  }

  it('does not take the caller type from the arguments', async () => {
    let row = await oneRow(CALLERS.agent, {
      action: 'update_board',
      patch: { mode: 'manual' },
      caller: { type: 'owner_page', name: 'owner' },
      actor: 'owner',
    });
    assert.equal(row.caller.type, 'agent_run');
  });

  it('records a refused held verdict as refused with a reason code', async () => {
    let row = await oneRow(CALLERS.agent, { action: 'update_column', columnId: 'ready', patch: { automation: { approvalMode: 'yolo' } } });
    assert.equal(row.result, 'refused');
    assert.match(row.reason, /^(pending_approval|blocked)$/);
  });

  it('records no row for a read-only action', async () => {
    let before = rows().length;
    await call(CALLERS.agent, { action: 'list_boards' });
    assert.equal(rows().length, before);
  });
});
