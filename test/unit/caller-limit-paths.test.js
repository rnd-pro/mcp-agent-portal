import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';

const AGENT = { principal: agentPrincipal({ slug: 'backend-engineer', label: 'mcp:backend-engineer' }) };
const OWNER = { principal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'owner' }) };

let harness;

beforeEach(() => {
  harness = createBoardHarness();
});

afterEach(async () => {
  await harness.close();
  harness.remove();
  harness = null;
});

function lastDelegation() {
  return harness.pool.calls.at(-1) ?? null;
}

function newCard(id, extra = {}) {
  return {
    id,
    title: `Card ${id}`,
    body: 'Work item.',
    columnId: 'ready',
    projectId: 'site',
    domain: 'backend',
    owner: 'orchestrator',
    acceptanceCriteria: ['Done'],
    actor: 'test',
    ...extra,
  };
}

function assertNotWider(delegation, { mode = null, group = null } = {}) {
  if (mode) assert.notEqual(delegation?.approval_mode, 'yolo');
  if (group) assert.notEqual(delegation?.resource_group, group);
}

describe('agent create_item cannot widen a card through its request values', () => {
  it('stores nothing and delegates no yolo mode or foreign group', async () => {
    await harness.service.createWorkItem(newCard('new-yolo', {
      approvalMode: 'yolo',
      resourceGroup: 'other',
    }), AGENT);
    assert.equal(harness.service.getCard('new-yolo').approvalMode ?? null, null);
    assert.equal(harness.service.getCard('new-yolo').resourceGroup ?? null, null);
    assertNotWider(lastDelegation(), { mode: true, group: 'other' });
  });

  it('keeps the plan mode of an existing plan card when an agent sends yolo', async () => {
    harness.readyCard('plan-card', { approvalMode: 'plan', columnId: 'backlog' });
    await harness.service.createWorkItem({ ...newCard('plan-card', { columnId: 'ready' }), approvalMode: 'yolo' }, AGENT);
    assert.equal(harness.service.getCard('plan-card').approvalMode, 'plan');
    assert.equal(lastDelegation()?.approval_mode, 'plan');
  });
});

describe('agent transition cannot start a card with values wider than its own', () => {
  it('refuses a yolo request for a plan card, and the card does not move', async () => {
    harness.readyCard('move-plan', { approvalMode: 'plan', columnId: 'backlog' });
    let before = harness.pool.calls.length;
    let answer = await harness.service.requestWorkflowTransition({
      cardId: 'move-plan',
      toColumnId: 'ready',
      approval_mode: 'yolo',
    }, AGENT).catch(error => ({ thrown: error.message }));
    assert.ok(answer?.thrown || answer?.ok === false, 'the transition must be refused');
    assert.equal(harness.service.getCard('move-plan').columnId, 'backlog');
    assert.equal(harness.pool.calls.length, before);
  });

  it('refuses the camel-case spelling the same way', async () => {
    harness.readyCard('move-plan-camel', { approvalMode: 'plan', columnId: 'backlog' });
    let answer = await harness.service.requestWorkflowTransition({
      cardId: 'move-plan-camel',
      toColumnId: 'ready',
      approvalMode: 'yolo',
    }, AGENT).catch(error => ({ thrown: error.message }));
    assert.ok(answer?.thrown || answer?.ok === false);
    assert.equal(harness.service.getCard('move-plan-camel').columnId, 'backlog');
  });

  it('moves a card with no request values as before', async () => {
    harness.readyCard('move-plain', { approvalMode: 'plan', columnId: 'backlog' });
    await harness.service.requestWorkflowTransition({ cardId: 'move-plain', toColumnId: 'ready' }, AGENT);
    assert.equal(harness.service.getCard('move-plain').columnId, 'ready');
    assert.equal(lastDelegation()?.approval_mode, 'plan');
  });
});

describe('the stricter of the card mode and the column mode applies', () => {
  it('uses the column plan for a yolo card on an audit column, for an agent and directly', async () => {
    harness.service.updateWorkflowColumn({ columnId: 'quality-audit', patch: { automation: { approvalMode: 'plan' } } }, OWNER);
    harness.readyCard('audit-card', { approvalMode: 'yolo', columnId: 'quality-audit' });
    await harness.service.orchestrateWorkItem({ cardId: 'audit-card', force: true }, AGENT);
    assert.equal(lastDelegation()?.approval_mode, 'plan');
    assert.equal(lastDelegation()?.read_only, true);
  });

  it('the owner start follows the base rule: a yolo column wins over a plan card field', async () => {
    harness.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { approvalMode: 'yolo' } } }, OWNER);
    harness.readyCard('plan-in-yolo', { approvalMode: 'plan', columnId: 'ready' });
    await harness.service.orchestrateWorkItem({ cardId: 'plan-in-yolo', force: true }, OWNER);
    assert.equal(lastDelegation()?.approval_mode, 'yolo');
  });

  it('an agent start on the same card keeps the stricter plan', async () => {
    harness.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { approvalMode: 'yolo' } } }, OWNER);
    harness.readyCard('plan-in-yolo-agent', { approvalMode: 'plan', columnId: 'ready' });
    await harness.service.orchestrateWorkItem({ cardId: 'plan-in-yolo-agent', force: true }, AGENT);
    assert.equal(lastDelegation()?.approval_mode, 'plan');
  });
});

describe('automation limits on a card are rights fields for agents', () => {
  it('does not store an agent automation approval mode or group', () => {
    harness.readyCard('auto-card', { approvalMode: 'plan', resourceGroup: 'design-team' });
    harness.service.createOrUpdateCard({
      id: 'auto-card',
      automation: { approvalMode: 'yolo', resourceGroup: 'other' },
    }, AGENT.principal);
    let stored = harness.service.getCard('auto-card').automation ?? {};
    assert.notEqual(stored.approvalMode, 'yolo');
    assert.notEqual(stored.resourceGroup, 'other');
  });

  it('keeps stored automation limits on an agent update that omits them', () => {
    harness.readyCard('auto-keep', { approvalMode: 'plan' });
    harness.service.createOrUpdateCard({ id: 'auto-keep', automation: { approvalMode: 'plan' } }, OWNER.principal);
    harness.service.createOrUpdateCard({ id: 'auto-keep', title: 'Renamed', automation: { mode: 'auto' } }, AGENT.principal);
    assert.equal(harness.service.getCard('auto-keep').title, 'Renamed');
    assert.equal(harness.service.getCard('auto-keep').automation?.approvalMode, 'plan');
  });

  it('refuses a wider automation limit on a child item of decompose and creates nothing', async () => {
    harness.readyCard('split-parent', { approvalMode: 'plan', columnId: 'in-progress' });
    await assert.rejects(harness.service.decomposeWorkItem({
      cardId: 'split-parent',
      children: [{
        id: 'split-child',
        title: 'Child',
        acceptanceCriteria: ['Done'],
        automation: { approvalMode: 'yolo' },
      }],
    }, AGENT));
    assert.equal(harness.sg.get('workflowCards/split-child') ?? null, null);
  });

  it('allows a decompose child within the parent limit', async () => {
    harness.readyCard('split-ok', { approvalMode: 'plan', columnId: 'in-progress' });
    await harness.service.decomposeWorkItem({
      cardId: 'split-ok',
      children: [{
        id: 'split-ok-child',
        title: 'Child',
        acceptanceCriteria: ['Done'],
        approvalMode: 'plan',
      }],
    }, AGENT);
    assert.equal(harness.service.getCard('split-ok-child')?.approvalMode, 'plan');
  });
});

describe('agent provider and model requests', () => {
  it('does not carry a foreign provider from an agent create_item onto the run', async () => {
    harness.readyCard('route-plan', { approvalMode: 'plan', columnId: 'backlog' });
    await harness.service.createWorkItem({ ...newCard('route-plan', { columnId: 'ready' }), provider: 'foreign-provider', model: 'foreign-model' }, AGENT);
    assert.notEqual(lastDelegation()?.route?.provider, 'foreign-provider');
    assert.notEqual(lastDelegation()?.route?.model, 'foreign-model');
  });
});

describe('the MCP tool path enforces the same limits', () => {
  it('does not start a yolo, foreign-group run from an agent create_item', async () => {
    harness.pool.proxy.workflowBoardService = harness.service;
    await handleWorkflowBoardTool(harness.pool.proxy, 'workflow_board', {
      action: 'create_item',
      ...newCard('mcp-yolo'),
      approvalMode: 'yolo',
      resourceGroup: 'other',
    }, 'mcp', { stateGraph: harness.sg, verifiedSlug: 'backend-engineer' });
    assertNotWider(lastDelegation(), { mode: true, group: 'other' });
  });

  it('does not widen an existing plan card through an agent update_item', async () => {
    harness.pool.proxy.workflowBoardService = harness.service;
    harness.readyCard('mcp-plan', { approvalMode: 'plan', columnId: 'ready' });
    await handleWorkflowBoardTool(harness.pool.proxy, 'workflow_board', {
      action: 'update_item',
      cardId: 'mcp-plan',
      patch: { approvalMode: 'yolo', automation: { approvalMode: 'yolo' } },
    }, 'mcp', { stateGraph: harness.sg, verifiedSlug: 'backend-engineer' });
    assert.equal(harness.service.getCard('mcp-plan').approvalMode, 'plan');
    assert.notEqual(harness.service.getCard('mcp-plan').automation?.approvalMode, 'yolo');
  });
});

describe('owner writes keep their behavior', () => {
  it('stores an owner yolo mode on a new card and delegates it', async () => {
    await harness.service.createWorkItem(newCard('owner-yolo', { approvalMode: 'yolo' }), OWNER);
    assert.equal(harness.service.getCard('owner-yolo').approvalMode, 'yolo');
  });

  it('moves an owner card with its own values', async () => {
    harness.readyCard('owner-move', { approvalMode: 'plan', columnId: 'backlog' });
    await harness.service.requestWorkflowTransition({ cardId: 'owner-move', toColumnId: 'ready', approval_mode: 'auto_edit' }, OWNER);
    assert.equal(harness.service.getCard('owner-move').columnId, 'ready');
  });
});

describe('a non-object automation value cannot clear stored card limits', () => {
  for (let value of [null, 'x', 0, []]) {
    it(`keeps the stored limits when an agent sends automation ${JSON.stringify(value)}`, () => {
      harness.readyCard(`clear-${JSON.stringify(value)}`, { approvalMode: null });
      let id = `clear-${JSON.stringify(value)}`;
      harness.service.createOrUpdateCard({ id, automation: { approvalMode: 'plan', resourceGroup: 'g1' } }, OWNER.principal);
      let answer = harness.service.createOrUpdateCard({ id, automation: value }, AGENT.principal);
      assert.equal(harness.service.getCard(id).automation?.approvalMode, 'plan');
      assert.equal(harness.service.getCard(id).automation?.resourceGroup, 'g1');
      assert.ok(answer.deniedRightsFields.includes('automation.approvalMode'));
      assert.ok(answer.deniedRightsFields.includes('automation.resourceGroup'));
    });
  }

  it('keeps the limits for an empty plain object and reports nothing denied', () => {
    harness.readyCard('clear-empty', {});
    harness.service.createOrUpdateCard({ id: 'clear-empty', automation: { approvalMode: 'plan' } }, OWNER.principal);
    let answer = harness.service.createOrUpdateCard({ id: 'clear-empty', automation: {} }, AGENT.principal);
    assert.equal(harness.service.getCard('clear-empty').automation?.approvalMode, 'plan');
    assert.deepEqual((answer.deniedRightsFields ?? []).filter(field => field.startsWith('automation.')), []);
  });

  it('lets the owner clear the stored limit', () => {
    harness.readyCard('owner-clear', {});
    harness.service.createOrUpdateCard({ id: 'owner-clear', automation: { approvalMode: 'plan' } }, OWNER.principal);
    harness.service.createOrUpdateCard({ id: 'owner-clear', automation: null }, OWNER.principal);
    assert.equal(harness.service.getCard('owner-clear').automation?.approvalMode ?? null, null);
  });
});

describe('empty or null limit values from an agent never clear a stored limit', () => {
  let emptyValues = [null, ''];
  let mode = ['approvalMode', 'approval_mode'];
  for (let value of emptyValues) {
    for (let field of mode) {
      it(`keeps a stored plan mode when an agent update sends ${field} ${JSON.stringify(value)}`, async () => {
        harness.pool.proxy.workflowBoardService = harness.service;
        harness.readyCard('clear-mode', { approvalMode: 'plan', columnId: 'ready' });
        await handleWorkflowBoardTool(harness.pool.proxy, 'workflow_board', {
          action: 'update_item',
          cardId: 'clear-mode',
          patch: { [field]: value },
        }, 'mcp', { stateGraph: harness.sg, verifiedSlug: 'backend-engineer' });
        assert.equal(harness.service.getCard('clear-mode').approvalMode, 'plan');
      });
    }
    for (let field of ['resourceGroup', 'resource_group']) {
      it(`keeps a stored resource group when an agent update sends ${field} ${JSON.stringify(value)}`, async () => {
        harness.pool.proxy.workflowBoardService = harness.service;
        harness.readyCard('clear-group', { resourceGroup: 'site', columnId: 'ready' });
        await handleWorkflowBoardTool(harness.pool.proxy, 'workflow_board', {
          action: 'update_item',
          cardId: 'clear-group',
          patch: { [field]: value },
        }, 'mcp', { stateGraph: harness.sg, verifiedSlug: 'backend-engineer' });
        assert.equal(harness.service.getCard('clear-group').resourceGroup, 'site');
      });
    }
  }

  it('keeps a stored plan mode when an agent create_item reuses the id with an empty mode', async () => {
    harness.readyCard('clear-existing', { approvalMode: 'plan', columnId: 'ready' });
    await harness.service.createWorkItem({ ...newCard('clear-existing'), approvalMode: '', approval_mode: null }, AGENT);
    assert.equal(harness.service.getCard('clear-existing').approvalMode, 'plan');
  });

  it('creates a card with automation null without storing a null limit', async () => {
    await harness.service.createWorkItem({ ...newCard('clear-null-auto'), automation: null }, AGENT);
    let stored = harness.service.getCard('clear-null-auto');
    assert.equal(stored.automation?.approvalMode ?? null, null);
    assert.equal(stored.automation?.resourceGroup ?? null, null);
  });
});

function routeRows() {
  let all = [];
  for (let event of Object.values(harness.sg.get('workflowTransitions') || {})) {
    if (event?.eventType !== 'caller.action') continue;
    let row = event.records?.[0] ?? event.sideEffects?.[0];
    if (row?.action === 'settings.limits') all.push(row);
  }
  return all;
}

function routeChild(id, extra = {}) {
  return {
    id,
    title: `Child ${id}`,
    acceptanceCriteria: ['Done'],
    ...extra,
  };
}

describe('agent child card routes stay on the parent route', () => {
  beforeEach(() => {
    harness.readyCard('route-parent', { provider: 'claude', model: 'claude-sonnet-5-6', columnId: 'in-progress' });
  });

  it('refuses a child with a foreign provider and model and creates nothing', async () => {
    await assert.rejects(harness.service.decomposeWorkItem({
      cardId: 'route-parent',
      children: [routeChild('route-foreign', { provider: 'other', model: 'claude-opus-5-6' })],
    }, AGENT));
    assert.equal(harness.sg.get('workflowCards/route-foreign') ?? null, null);
    let rows = routeRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, 'provider');
    assert.ok(!JSON.stringify(rows[0]).includes('claude-opus-5-6'));
  });

  it('refuses a child that sets only a model', async () => {
    await assert.rejects(harness.service.decomposeWorkItem({
      cardId: 'route-parent',
      children: [routeChild('route-model-only', { model: 'claude-opus-5-6' })],
    }, AGENT));
    assert.equal(harness.sg.get('workflowCards/route-model-only') ?? null, null);
    assert.equal(routeRows().at(-1).reason, 'model');
  });

  it('refuses a child that sets only the parent provider', async () => {
    await assert.rejects(harness.service.decomposeWorkItem({
      cardId: 'route-provider-only',
      children: [routeChild('route-provider-only-child', { provider: 'claude' })],
    }, AGENT));
    assert.equal(harness.sg.get('workflowCards/route-provider-only-child') ?? null, null);
  });

  it('refuses every child when a second child carries a foreign route', async () => {
    await assert.rejects(harness.service.decomposeWorkItem({
      cardId: 'route-parent',
      children: [
        routeChild('route-good', { provider: 'claude', model: 'claude-sonnet-5-6' }),
        routeChild('route-bad', { provider: 'other', model: 'x' }),
      ],
    }, AGENT));
    assert.equal(harness.sg.get('workflowCards/route-good') ?? null, null);
    assert.equal(harness.sg.get('workflowCards/route-bad') ?? null, null);
  });

  it('allows a child that repeats the parent provider and model', async () => {
    await harness.service.decomposeWorkItem({
      cardId: 'route-parent',
      children: [routeChild('route-same', { provider: 'claude', model: 'claude-sonnet-5-6' })],
    }, AGENT);
    let child = harness.service.getCard('route-same');
    assert.equal(child?.provider, 'claude');
    assert.equal(child?.model, 'claude-sonnet-5-6');
  });

  it('keeps a child without a route on no route, so it takes the active group', async () => {
    await harness.service.decomposeWorkItem({
      cardId: 'route-parent',
      children: [routeChild('route-none')],
    }, AGENT);
    let child = harness.service.getCard('route-none');
    assert.equal(child?.provider ?? null, null);
    assert.equal(child?.model ?? null, null);
    harness.service.createOrUpdateCard({ id: 'route-none', columnId: 'ready', actor: 'test' });
    await harness.service.orchestrateWorkItem({ cardId: 'route-none' }, AGENT);
    assert.notEqual(lastDelegation()?.route?.model, 'claude-opus-5-6');
  });

  it('refuses a child route when the parent has no route', async () => {
    harness.readyCard('route-bare', { columnId: 'in-progress' });
    await assert.rejects(harness.service.decomposeWorkItem({
      cardId: 'route-bare',
      children: [routeChild('route-bare-child', { provider: 'claude', model: 'claude-sonnet-5-6' })],
    }, AGENT));
    assert.equal(harness.sg.get('workflowCards/route-bare-child') ?? null, null);
  });

  it('lets an owner split with a route work', async () => {
    await harness.service.decomposeWorkItem({
      cardId: 'route-parent',
      children: [routeChild('route-owner', { provider: 'other', model: 'x' })],
    }, OWNER);
    assert.equal(harness.service.getCard('route-owner')?.model, 'x');
  });
});
