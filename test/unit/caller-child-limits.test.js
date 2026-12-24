import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';

const AGENT = { principal: agentPrincipal({ slug: 'backend-engineer', label: 'mcp:backend-engineer' }) };
const OWNER_CONTEXT = { principal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'owner' }) };

let harness;

beforeEach(async () => {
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

function limitRows() {
  let rows = [];
  for (let event of Object.values(harness.sg.get('workflowTransitions') ?? {})) {
    if (event?.eventType !== 'caller.action') continue;
    let row = event.records?.[0] ?? event.sideEffects?.[0];
    if (row?.action === 'settings.limits' && row.result === 'refused') rows.push(row);
  }
  return rows;
}

function childOf(parentId, id, extra = {}) {
  return {
    id,
    title: `Child ${id}`,
    acceptanceCriteria: ['Done'],
    ...extra,
  };
}

function split(cardId, children, context = AGENT) {
  return harness.service.decomposeWorkItem({ cardId, childItems: children }, context);
}

describe('an agent split inherits the card-level limits of its parent', async () => {
  it('audit scenario: plan on the parent refuses yolo, and a child without a mode cannot escape it', async () => {
    harness.readyCard('audit-parent', { columnId: 'in-progress', automation: { approvalMode: 'plan' } });
    await assert.rejects(harness.service.orchestrateWorkItem({
      cardId: 'audit-parent',
      approval_mode: 'yolo',
      force: true,
    }, AGENT));
    assert.equal(harness.pool.calls.length, 0);

    await split('audit-parent', [childOf('audit-parent', 'audit-child')]);
    let child = harness.service.getCard('audit-child');
    assert.equal(child.automation?.approvalMode, 'plan');

    let refused = await harness.service.requestWorkflowTransition({
      cardId: 'audit-child',
      toColumnId: 'ready',
      approval_mode: 'yolo',
    }, AGENT).catch(error => ({ thrown: error.message }));
    assert.ok(refused?.thrown || refused?.ok === false, 'the child move must be refused');
    assert.notEqual(harness.service.getCard('audit-child').columnId, 'ready');
    assert.equal(harness.pool.calls.length, 0);

    await harness.service.requestWorkflowTransition({ cardId: 'audit-child', toColumnId: 'ready' }, AGENT);
    assert.equal(harness.service.getCard('audit-child').columnId, 'ready');
    assert.equal(lastDelegation()?.approval_mode, 'plan');
  });

  it('keeps a grandchild limited by the inherited plan', async () => {
    harness.readyCard('grand-parent', { columnId: 'in-progress', automation: { approvalMode: 'plan' } });
    await split('grand-parent', [childOf('grand-parent', 'grand-child')]);
    await split('grand-child', [childOf('grand-child', 'grand-grandchild')]);
    assert.equal(harness.service.getCard('grand-grandchild').automation?.approvalMode, 'plan');
  });

  it('does not copy a column limit onto the child', async () => {
    harness.service.updateWorkflowColumn({ columnId: 'in-progress', patch: { automation: { approvalMode: 'plan' } } }, OWNER_CONTEXT);
    harness.readyCard('column-parent', { columnId: 'in-progress' });
    await split('column-parent', [childOf('column-parent', 'column-child')]);
    assert.equal(harness.service.getCard('column-child').automation?.approvalMode ?? null, null);
  });

  const SOURCES = [
    ['field', { approvalMode: 'plan' }],
    ['automation camel', { automation: { approvalMode: 'plan' } }],
    ['automation snake', { automation: { approval_mode: 'plan' } }],
  ];
  const CHILD_VALUES = [
    ['omitted', {}],
    ['null', { approvalMode: null }],
    ['empty text', { approvalMode: '' }],
    ['none', { approvalMode: 'none' }],
    ['false', { approvalMode: false }],
    ['zero', { approvalMode: 0 }],
    ['same mode', { approvalMode: 'plan' }],
  ];
  for (let [sourceName, source] of SOURCES) {
    for (let [valueName, value] of CHILD_VALUES) {
      it(`stores plan for a child whose value is ${valueName} and whose parent holds plan in ${sourceName}`, async () => {
        let id = `matrix-${sourceName.replace(/\W/g, '')}-${valueName.replace(/\W/g, '')}`;
        harness.readyCard(id, { columnId: 'in-progress', ...source });
        await split(id, [childOf(id, `${id}-child`, value)]);
        let child = harness.service.getCard(`${id}-child`);
        let stored = child.automation?.approvalMode ?? child.approvalMode ?? null;
        assert.equal(stored, 'plan');
      });
    }
  }

  it('a narrower child mode stays narrower, a wider one is refused', async () => {
    harness.readyCard('narrow-parent', { columnId: 'in-progress', automation: { approvalMode: 'auto_edit' } });
    await split('narrow-parent', [childOf('narrow-parent', 'narrow-child', { approvalMode: 'plan' })]);
    assert.equal(harness.service.getCard('narrow-child').automation?.approvalMode, 'plan');
    await assert.rejects(split('narrow-parent', [childOf('narrow-parent', 'wide-child', { approvalMode: 'yolo' })]));
    assert.equal(harness.sg.get('workflowCards/wide-child') ?? null, null);
  });

  it('inherits a resource group from automation', async () => {
    harness.readyCard('group-parent', { columnId: 'in-progress', automation: { resourceGroup: 'design-team' } });
    await split('group-parent', [childOf('group-parent', 'group-child')]);
    assert.equal(harness.service.getCard('group-child').automation?.resourceGroup, 'design-team');
  });

  it('a card group of none does not hide the column group from the start cap', async () => {
    harness.service.updateWorkflowColumn({ columnId: 'in-progress', patch: { automation: { resourceGroup: 'design-team' } } }, OWNER_CONTEXT);
    harness.readyCard('none-group', { columnId: 'in-progress', resourceGroup: 'none' });
    let before = harness.pool.calls.length;
    await harness.service.orchestrateWorkItem({
      cardId: 'none-group',
      resource_group: 'design-team',
      force: true,
    }, AGENT);
    assert.equal(harness.pool.calls.length, before + 1);
  });

  it('an unlimited parent splits as before', async () => {
    harness.readyCard('plain-parent', { columnId: 'in-progress' });
    await split('plain-parent', [childOf('plain-parent', 'plain-child')]);
    assert.equal(harness.service.getCard('plain-child').automation?.approvalMode ?? null, null);
  });
});

describe('an agent start is capped at the calling run and the target card', async () => {
  it('refuses yolo from an agent whose run is held to plan, on an unlimited card', async () => {
    harness.readyCard('held-run', { columnId: 'in-progress', approvalMode: 'plan' });
    await harness.service.orchestrateWorkItem({ cardId: 'held-run', force: true }, AGENT);
    let taskId = harness.runOf('held-run').taskIds[0];
    harness.readyCard('unlimited', { columnId: 'ready' });
    let before = harness.pool.calls.length;
    await assert.rejects(harness.service.orchestrateWorkItem({
      cardId: 'unlimited',
      approval_mode: 'yolo',
      force: true,
    }, { ...AGENT, caller: { type: 'agent_run', taskId } }));
    assert.equal(harness.pool.calls.length, before);
    assert.ok(limitRows().some(row => row.target === 'card:unlimited'));
  });

  it('accepts an unlimited start without a value from a run held to plan', async () => {
    harness.readyCard('held-run-2', { columnId: 'in-progress', approvalMode: 'plan' });
    await harness.service.orchestrateWorkItem({ cardId: 'held-run-2', force: true }, AGENT);
    let taskId = harness.runOf('held-run-2').taskIds[0];
    harness.readyCard('unlimited-2', { columnId: 'ready' });
    await harness.service.orchestrateWorkItem({ cardId: 'unlimited-2', force: true }, { ...AGENT, caller: { type: 'agent_run', taskId } });
    assert.equal(lastDelegation()?.approval_mode ?? null, null);
  });
});

describe('precedence for owner and daemon starts keeps the base rule', async () => {
  it('uses the card automation over the column, as the base does', async () => {
    harness.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { approvalMode: 'plan' } } }, OWNER_CONTEXT);
    harness.readyCard('owner-auto', { columnId: 'ready', automation: { approvalMode: 'yolo' } });
    await harness.service.orchestrateWorkItem({ cardId: 'owner-auto', force: true }, OWNER_CONTEXT);
    assert.equal(lastDelegation()?.approval_mode, 'yolo');
  });

  it('uses the column yolo over the card field plan, as the base does', async () => {
    harness.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { approvalMode: 'yolo' } } }, OWNER_CONTEXT);
    harness.readyCard('owner-field', { columnId: 'ready', approvalMode: 'plan' });
    await harness.service.orchestrateWorkItem({ cardId: 'owner-field', force: true }, OWNER_CONTEXT);
    assert.equal(lastDelegation()?.approval_mode, 'yolo');
  });

  it('gives an agent the strictest of the two rows', async () => {
    harness.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { approvalMode: 'yolo' } } }, OWNER_CONTEXT);
    harness.readyCard('agent-field', { columnId: 'ready', approvalMode: 'plan' });
    await harness.service.orchestrateWorkItem({ cardId: 'agent-field', force: true }, AGENT);
    assert.equal(lastDelegation()?.approval_mode, 'plan');
  });
});

describe('an agent split and create keep the card limit even when the child names a wider value', async () => {
  it('create_item with parent inherits the parent plan', async () => {
    harness.readyCard('create-parent', { columnId: 'in-progress', approvalMode: 'plan' });
    await harness.service.createOrUpdateCard({
      id: 'create-child',
      title: 'Create child',
      acceptanceCriteria: ['Done'],
      parentCardId: 'create-parent',
      columnId: 'backlog',
      automation: { approvalMode: 'yolo' },
    }, AGENT.principal);
    assert.notEqual(harness.service.getCard('create-child').automation?.approvalMode, 'yolo');
    assert.equal(harness.service.getCard('create-child').automation?.approvalMode, 'plan');
  });
});

const UNIDENTIFIED_CONTEXT = {
  principal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'unidentified' }),
  caller: { type: 'unidentified', name: 'unidentified', taskId: null, runId: null },
};

function createReady(id, args, context) {
  return harness.service.createWorkItem({
    id,
    title: `Card ${id}`,
    body: 'Work item.',
    columnId: 'ready',
    projectId: 'site',
    domain: 'backend',
    owner: 'orchestrator',
    acceptanceCriteria: ['Done'],
    force: true,
    ...args,
  }, context);
}

describe('card creation keeps the route fields an owner or an unidentified program requests', async () => {
  it('an owner page creating in a yolo column starts with the requested plan', async () => {
    harness.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { mode: 'auto', approvalMode: 'yolo' } } }, OWNER_CONTEXT);
    await createReady('owner-create-plan', { approval_mode: 'plan' }, OWNER_CONTEXT);
    assert.equal(lastDelegation()?.approval_mode, 'plan');
  });

  it('an unidentified program creating in a yolo column starts with the requested plan', async () => {
    harness.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { mode: 'auto', approvalMode: 'yolo' } } }, OWNER_CONTEXT);
    await createReady('unidentified-create-plan', { approval_mode: 'plan' }, UNIDENTIFIED_CONTEXT);
    assert.equal(lastDelegation()?.approval_mode, 'plan');
  });

  it('an owner page creating passes the requested resource group on', async () => {
    harness.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { mode: 'auto', resourceGroup: 'other-team' } } }, OWNER_CONTEXT);
    await createReady('owner-create-group', { resource_group: 'design-team' }, OWNER_CONTEXT);
    assert.equal(lastDelegation()?.resource_group, 'design-team');
  });

  it('an agent creating with a yolo request stays at the column plan', async () => {
    harness.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { mode: 'auto', approvalMode: 'plan' } } }, OWNER_CONTEXT);
    await createReady('agent-create-yolo', { approval_mode: 'yolo' }, AGENT);
    assert.equal(lastDelegation()?.approval_mode, 'plan');
  });

  it('a second card started by a later create keeps its own route, not the earlier request', async () => {
    harness.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { mode: 'auto', approvalMode: 'yolo' } } }, OWNER_CONTEXT);
    await createReady('first-create-plan', { approval_mode: 'plan' }, OWNER_CONTEXT);
    assert.equal(lastDelegation()?.approval_mode, 'plan');
    await createReady('second-create-plain', { projectId: 'other-site' }, OWNER_CONTEXT);
    assert.equal(lastDelegation()?.approval_mode, 'yolo');
  });
});

describe('refused agent routes are journaled once, with the card id or a placeholder', async () => {
  it('a foreign provider on orchestrate starts nothing and leaves one row', async () => {
    harness.readyCard('foreign-provider-orch', { columnId: 'ready' });
    let before = harness.pool.calls.length;
    await assert.rejects(harness.service.orchestrateWorkItem({
      cardId: 'foreign-provider-orch',
      provider: 'foreign-provider',
      force: true,
    }, AGENT));
    assert.equal(harness.pool.calls.length, before);
    let rows = limitRows().filter(row => row.target === 'card:foreign-provider-orch');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, 'provider');
  });

  it('a foreign model on a move starts nothing and leaves one row', async () => {
    harness.readyCard('foreign-model-move', { columnId: 'backlog' });
    let before = harness.pool.calls.length;
    await harness.service.requestWorkflowTransition({
      cardId: 'foreign-model-move',
      toColumnId: 'ready',
      model: 'foreign-model',
    }, AGENT).catch(() => null);
    assert.equal(harness.pool.calls.length, before);
    let rows = limitRows().filter(row => row.target === 'card:foreign-model-move');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, 'model');
  });

  it('a card id that is free text enters the journal only as invalid', async () => {
    await createReady('secret text sk-123 hello', { approval_mode: 'yolo' }, AGENT).catch(() => null);
    let rows = limitRows();
    assert.ok(rows.some(row => row.target === 'card:invalid'));
    let callerRows = Object.values(harness.sg.get('workflowTransitions') ?? {})
      .filter(event => event?.eventType === 'caller.action');
    assert.equal(JSON.stringify(callerRows).includes('sk-123'), false);
  });
});
