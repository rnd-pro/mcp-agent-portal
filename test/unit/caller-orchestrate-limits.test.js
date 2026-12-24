import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { agentPrincipal } from '../../src/node/server/principal.js';
import { normalizeWorkflowCardInput } from '../../src/iso/workflow-board.js';

let harness;
let AGENT = { principal: agentPrincipal({ slug: 'backend-engineer', label: 'mcp:backend-engineer' }) };

afterEach(async () => {
  if (!harness) return;
  await harness.close();
  harness.remove();
  harness = null;
});

function delegated() {
  return harness.pool.calls.at(-1);
}

async function orchestrate(cardId, args = {}) {
  return harness.service.orchestrateWorkItem({ cardId, force: true, ...args }, AGENT);
}

describe('an empty or spelled-twice approval mode cannot lift a card limit', () => {
  it('delegates a plan card as plan when the call omits the mode or sends it empty', async () => {
    harness = createBoardHarness();
    harness.readyCard('plan-card', { approvalMode: 'plan' });
    for (let args of [{}, { approval_mode: '' }, { approval_mode: '  ' }, { approvalMode: '' }]) {
      await orchestrate('plan-card', args);
      assert.equal(delegated().approval_mode, 'plan', JSON.stringify(args));
    }
  });

  it('refuses a looser mode sent in either spelling, and an empty one does not hide it', async () => {
    harness = createBoardHarness();
    harness.readyCard('plan-card', { approvalMode: 'plan' });
    for (let args of [
      { approval_mode: 'yolo' },
      { approvalMode: 'yolo' },
      { approval_mode: '', approvalMode: 'yolo' },
      { approval_mode: 'yolo', approvalMode: 'plan' },
    ]) {
      await assert.rejects(orchestrate('plan-card', args), /sets approvalMode "yolo"/, JSON.stringify(args));
    }
  });

  it('accepts the stricter spelling when the other one is empty', async () => {
    harness = createBoardHarness();
    harness.readyCard('plan-card', { approvalMode: 'plan' });
    await orchestrate('plan-card', { approval_mode: '', approvalMode: 'plan' });
    assert.equal(delegated().approval_mode, 'plan');
  });

  it('treats an empty resource group like an omitted one and refuses a different group', async () => {
    harness = createBoardHarness();
    harness.readyCard('grouped', { approvalMode: 'plan', resourceGroup: 'design-team' });
    await orchestrate('grouped', { resource_group: '' });
    assert.equal(delegated().resource_group, 'design-team');
    await orchestrate('grouped', { resourceGroup: '   ' });
    assert.equal(delegated().resource_group, 'design-team');
    await assert.rejects(orchestrate('grouped', { resource_group: 'other-team' }), /sets resourceGroup "other-team"/);
  });
});

describe('stored card limits keep the same spelling rule', () => {
  it('keeps the mode of the snake-case spelling when the camel-case one is empty', () => {
    let card = normalizeWorkflowCardInput({ id: 'c1', title: 'C', approvalMode: '', approval_mode: 'plan' });
    assert.equal(card.approvalMode, 'plan');
    let grouped = normalizeWorkflowCardInput({ id: 'c2', title: 'C', resourceGroup: ' ', resource_group: 'design-team' });
    assert.equal(grouped.resourceGroup, 'design-team');
  });
});
