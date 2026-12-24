import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';

const AGENT_CALLER = { type: 'agent_run', name: 'backend-engineer', taskId: 'task-agent', runId: 'run-agent' };
const AGENT = { principal: agentPrincipal({ slug: 'backend-engineer', label: 'mcp:backend-engineer' }), caller: AGENT_CALLER };

let harness;

beforeEach(() => {
  harness = createBoardHarness();
});

afterEach(async () => {
  await harness.close();
  harness.remove();
  harness = null;
});

function limitRows() {
  let all = [];
  for (let event of Object.values(harness.sg.get('workflowTransitions') || {})) {
    if (event?.eventType !== 'caller.action') continue;
    let row = event.records?.[0] ?? event.sideEffects?.[0];
    if (row?.action === 'settings.limits') all.push(row);
  }
  return all;
}

describe('refused limit widening leaves one settings.limits row', () => {
  it('records a refused agent transition with the field name only', async () => {
    harness.readyCard('journal-move', { approvalMode: 'plan', columnId: 'backlog' });
    await harness.service.requestWorkflowTransition({
      cardId: 'journal-move',
      toColumnId: 'ready',
      approval_mode: 'yolo',
    }, AGENT);
    let rows = limitRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].target, 'card:journal-move');
    assert.equal(rows[0].result, 'refused');
    assert.equal(rows[0].reason, 'approvalMode');
    assert.deepEqual(rows[0].caller, AGENT_CALLER);
  });

  it('records a refused agent orchestration once and starts nothing', async () => {
    harness.readyCard('journal-orch', { approvalMode: 'plan', columnId: 'ready' });
    let before = harness.pool.calls.length;
    await assert.rejects(harness.service.orchestrateWorkItem({
      cardId: 'journal-orch',
      approval_mode: 'yolo',
    }, AGENT));
    assert.equal(limitRows().length, 1);
    assert.equal(limitRows()[0].target, 'card:journal-orch');
    assert.equal(harness.pool.calls.length, before);
  });

  it('records a refused decompose child against the parent card once and creates nothing', async () => {
    harness.readyCard('journal-split', { approvalMode: 'plan', columnId: 'in-progress' });
    await assert.rejects(harness.service.decomposeWorkItem({
      cardId: 'journal-split',
      children: [{
        id: 'journal-child',
        title: 'Child',
        acceptanceCriteria: ['Done'],
        automation: { approvalMode: 'yolo' },
      }],
    }, AGENT));
    let rows = limitRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].target, 'card:journal-split');
    assert.equal(rows[0].reason, 'approvalMode');
    assert.equal(harness.sg.get('workflowCards/journal-child') ?? null, null);
  });

  it('records a denied automation limit on an agent update, with the field path only', async () => {
    harness.readyCard('journal-auto', { approvalMode: 'plan', columnId: 'ready' });
    await harness.service.updateWorkItem({
      cardId: 'journal-auto',
      automation: { approvalMode: 'yolo' },
    }, AGENT);
    let rows = limitRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].target, 'card:journal-auto');
    assert.equal(rows[0].reason, 'automation.approvalMode');
    assert.equal(harness.service.getCard('journal-auto').approvalMode, 'plan');
  });

  it('records a refused MCP create_item with an agent caller', async () => {
    harness.readyCard('journal-mcp', { approvalMode: 'plan', columnId: 'ready' });
    await handleWorkflowBoardTool(harness.pool.proxy, 'workflow_board', {
      action: 'create_item',
      id: 'journal-mcp',
      approvalMode: 'yolo',
      title: 'Card',
      acceptanceCriteria: ['Done'],
    }, 'mcp', {
      stateGraph: harness.sg,
      context: { caller: AGENT_CALLER },
    });
    let rows = limitRows();
    assert.equal(rows.length, 1);
    assert.match(rows[0].target, /^card:/);
    assert.notEqual(rows[0].target, 'card:journal-mcp');
    assert.equal(rows[0].reason, 'approvalMode');
    assert.equal(harness.service.getCard(rows[0].target.slice('card:'.length)).approvalMode ?? null, null);
    assert.equal(harness.service.getCard('journal-mcp').approvalMode, 'plan');
  });

  it('writes no settings.limits row for an accepted agent transition', async () => {
    harness.readyCard('journal-ok', { approvalMode: 'plan', columnId: 'backlog' });
    await harness.service.requestWorkflowTransition({
      cardId: 'journal-ok',
      toColumnId: 'ready',
      approval_mode: 'plan',
    }, AGENT);
    assert.equal(limitRows().length, 0);
  });

  it('writes no settings.limits row for an owner write', async () => {
    harness.readyCard('journal-owner', { approvalMode: 'plan', columnId: 'ready' });
    await harness.service.updateWorkItem({
      cardId: 'journal-owner',
      approvalMode: 'auto_edit',
    }, { principal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'owner' }) });
    assert.equal(limitRows().length, 0);
  });
});
