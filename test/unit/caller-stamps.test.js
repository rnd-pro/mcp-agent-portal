import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { agentPrincipal, derivePrincipal } from '../../src/node/server/principal.js';

const CONTRACT = { owner: 'orchestrator', acceptanceCriteria: ['Report evidence'], columnId: 'ready' };
const LOOPBACK = derivePrincipal({ channel: 'loopback' });
const AUTH = { approvedBy: 'owner', reason: 'Owner approved the premium route' };
const OWNER = { type: 'owner_page', name: 'owner' };
const AGENT = { type: 'agent_run', name: 'orchestrator', taskId: 't3', runId: 'r3' };
const AGENT_PRINCIPAL = agentPrincipal({ slug: 'orchestrator' });

describe('decompose records who split the card', () => {
  it('stamps each child and the decomposition with the caller, ignoring a forged payload stamp', async () => {
    let { service, sg } = createBoardHarness();
    await service.createWorkItem({ ...CONTRACT, id: 'request', title: 'Split me' }, { principal: LOOPBACK });
    let forged = { type: 'owner_page', name: 'owner', at: 1 };
    await service.decomposeWorkItem({
      cardId: 'request',
      childItems: [{ ...CONTRACT, id: 'child-a', title: 'A', metadata: { callerStamps: { createdBy: forged } } }],
    }, { principal: LOOPBACK, caller: { type: 'agent_run', name: 'implementer', taskId: 't1', runId: 'r1' } });
    let child = service.getCard('child-a');
    assert.equal(child.metadata.callerStamps.createdBy.type, 'agent_run');
    assert.equal(child.metadata.callerStamps.createdBy.name, 'implementer');
    let event = Object.values(sg.get('workflowTransitions') ?? {}).find(item => item.eventType === 'decomposition');
    assert.ok(event.sideEffects.some(effect => effect.type === 'decomposition_caller' && effect.createdBy.type === 'agent_run' && effect.createdBy.name === 'implementer'));
  });

  it('stamps an unidentified local program and still splits', async () => {
    let { service } = createBoardHarness();
    await service.createWorkItem({ ...CONTRACT, id: 'request', title: 'Split me' }, { principal: LOOPBACK });
    await service.decomposeWorkItem({ cardId: 'request', childItems: [{ ...CONTRACT, id: 'child-b', title: 'B' }] }, { principal: LOOPBACK });
    assert.equal(service.getCard('child-b').metadata.callerStamps.createdBy.type, 'unidentified');
  });
});

describe('role choice records who chose each stage', () => {
  it('stamps each chosen stage with the caller, drops a forged stamp and keeps untouched stages', async () => {
    let { service } = createBoardHarness();
    let forged = { type: 'owner_page', name: 'owner', at: 1 };
    await service.createWorkItem({
      ...CONTRACT,
      id: 'role-card',
      title: 'Role choice',
      metadata: { roleChoice: { execute: { agent: 'implementer', reason: 'Scoped change' } }, callerStamps: { roleChoice: { execute: forged } } },
    }, { principal: LOOPBACK, caller: { type: 'agent_run', name: 'orchestrator', taskId: 't2', runId: 'r2' } });
    let created = service.getCard('role-card');
    assert.equal(created.metadata.callerStamps.roleChoice.execute.type, 'agent_run');
    assert.equal(created.metadata.callerStamps.roleChoice.execute.name, 'orchestrator');
    await service.updateWorkItem({
      cardId: 'role-card',
      patch: { metadata: { roleChoice: { audit: { agent: 'reviewer', reason: 'Independent check' } }, callerStamps: { roleChoice: { audit: forged } } } },
    }, { principal: LOOPBACK, caller: { type: 'unidentified', name: 'unidentified' } });
    let updated = service.getCard('role-card');
    assert.equal(updated.metadata.callerStamps.roleChoice.audit.type, 'unidentified');
    assert.equal(updated.metadata.callerStamps.roleChoice.execute.type, 'agent_run');
  });
});

describe('model authorization counts only from the owner page', () => {
  it('keeps the owner value on create and records it as the owner stamp', async () => {
    let { service } = createBoardHarness();
    await service.createWorkItem({ ...CONTRACT, id: 'owner-card', title: 'Owned', modelAuthorization: AUTH }, { principal: LOOPBACK, caller: OWNER });
    let owned = service.getCard('owner-card');
    assert.deepEqual(owned.modelAuthorization, AUTH);
    assert.equal(owned.metadata.callerStamps.modelAuthorization.type, 'owner_page');
  });

  it('drops an agent claim on create and records the claim without its text', async () => {
    let { service } = createBoardHarness();
    let created = await service.createWorkItem({ ...CONTRACT, id: 'agent-card', title: 'Claimed', model_authorization: AUTH }, { principal: AGENT_PRINCIPAL, caller: AGENT });
    let claimed = service.getCard('agent-card');
    assert.equal(claimed.modelAuthorization ?? null, null);
    assert.equal(claimed.metadata.callerStamps.modelAuthorizationClaim.type, 'agent_run');
    assert.ok(!JSON.stringify(claimed.metadata.callerStamps).includes('Owner approved'));
    assert.deepEqual(created.deniedRightsFields, ['modelAuthorization']);
  });

  it('refuses an authorization from a local program or an unidentified caller on create, update and decompose', async () => {
    for (let caller of [{ type: 'unidentified', name: 'unidentified' }, { type: 'local_tool', name: 'cli' }]) {
      let { service } = createBoardHarness();
      let created = await service.createWorkItem({ ...CONTRACT, id: 'parent', title: 'Parent', modelAuthorization: AUTH }, { principal: LOOPBACK, caller });
      assert.equal(service.getCard('parent').modelAuthorization ?? null, null, caller.type);
      assert.deepEqual(created.deniedRightsFields, ['modelAuthorization'], caller.type);
      assert.equal(service.getCard('parent').metadata.callerStamps.modelAuthorizationClaim.type, caller.type);

      await service.createWorkItem({ ...CONTRACT, id: 'owned', title: 'Owned' }, { principal: LOOPBACK, caller: OWNER });
      await service.updateWorkItem({ cardId: 'owned', patch: { modelAuthorization: AUTH } }, { principal: LOOPBACK, caller });
      assert.equal(service.getCard('owned').modelAuthorization ?? null, null, caller.type);
      assert.equal(service.getCard('owned').metadata.callerStamps.modelAuthorizationClaim.type, caller.type);

      let split = await service.decomposeWorkItem({
        cardId: 'parent',
        childItems: [{ ...CONTRACT, id: `child-${caller.type}`, title: 'Child', modelAuthorization: AUTH }],
      }, { principal: LOOPBACK, caller });
      assert.deepEqual(split.deniedRightsFields, ['modelAuthorization'], caller.type);
      assert.equal(service.getCard(`child-${caller.type}`).modelAuthorization ?? null, null, caller.type);
    }
  });

  it('keeps the stored owner value when an agent updates the card, and the owner creator stays', async () => {
    let { service } = createBoardHarness();
    await service.createWorkItem({ ...CONTRACT, id: 'kept-card', title: 'Kept', modelAuthorization: AUTH }, { principal: LOOPBACK, caller: OWNER });
    await service.updateWorkItem({
      cardId: 'kept-card',
      patch: { modelAuthorization: { approvedBy: 'agent', reason: 'forged' }, title: 'Renamed' },
    }, { principal: AGENT_PRINCIPAL, caller: AGENT });
    let card = service.getCard('kept-card');
    assert.deepEqual(card.modelAuthorization, AUTH);
    assert.equal(card.title, 'Renamed');
    assert.equal(card.metadata.callerStamps.modelAuthorization.type, 'owner_page');
    assert.equal(card.metadata.callerStamps.createdBy.type, 'owner_page');
    assert.equal(card.metadata.callerStamps.createdBy.name, 'owner');
  });
});

describe('an agent cannot widen the approval mode or resource group of a child', () => {
  async function parentWith(service, fields) {
    await service.createWorkItem({ ...CONTRACT, id: 'parent', title: 'Parent', ...fields }, { principal: LOOPBACK });
  }

  it('refuses a child with a higher approval mode than the parent and creates nothing', async () => {
    let { service, sg } = createBoardHarness();
    await parentWith(service, { approvalMode: 'plan' });
    await assert.rejects(
      service.decomposeWorkItem({ cardId: 'parent', childItems: [{ ...CONTRACT, id: 'wide', title: 'Wide', approvalMode: 'yolo' }] }, { principal: AGENT_PRINCIPAL, caller: AGENT }),
      /approvalMode "yolo"/,
    );
    assert.equal(sg.get('workflowCards/wide'), undefined);
  });

  it('accepts a child with an equal or lower approval mode, and one that omits it', async () => {
    let { service } = createBoardHarness();
    await parentWith(service, { approvalMode: 'auto_edit' });
    await service.decomposeWorkItem({
      cardId: 'parent',
      childItems: [
        { ...CONTRACT, id: 'equal', title: 'Equal', approvalMode: 'auto_edit' },
        { ...CONTRACT, id: 'lower', title: 'Lower', approvalMode: 'plan' },
        { ...CONTRACT, id: 'omitted', title: 'Omitted' },
      ],
    }, { principal: AGENT_PRINCIPAL, caller: AGENT });
    assert.ok(service.getCard('equal'));
    assert.ok(service.getCard('lower'));
    assert.ok(service.getCard('omitted'));
  });

  it('refuses a child in another resource group and accepts the parent group', async () => {
    let { service, sg } = createBoardHarness();
    await parentWith(service, { resourceGroup: 'group-a' });
    await assert.rejects(
      service.decomposeWorkItem({ cardId: 'parent', childItems: [{ ...CONTRACT, id: 'other', title: 'Other', resourceGroup: 'group-b' }] }, { principal: AGENT_PRINCIPAL, caller: AGENT }),
      /resourceGroup "group-b"/,
    );
    assert.equal(sg.get('workflowCards/other'), undefined);
    await service.decomposeWorkItem({ cardId: 'parent', childItems: [{ ...CONTRACT, id: 'same', title: 'Same', resourceGroup: 'group-a' }] }, { principal: AGENT_PRINCIPAL, caller: AGENT });
    assert.ok(service.getCard('same'));
  });
});

describe('delegation arguments keep a model authorization only from the owner page', () => {
  it('removes an agent claim from arguments, route and resource group routes', async () => {
    let { screenDelegationArguments } = await import('../../src/node/orchestration/caller-stamp.js');
    let args = {
      model_authorization: AUTH,
      route: { provider: 'x', authorization: AUTH },
      resource_group_routes: [{ route: 'a', authorization: AUTH }],
      prompt: 'hi',
    };
    let screened = screenDelegationArguments(AGENT, args);
    assert.equal(screened.args.model_authorization, undefined);
    assert.equal(screened.args.route.authorization, undefined);
    assert.equal(screened.args.resource_group_routes[0].authorization, undefined);
    assert.equal(screened.args.prompt, 'hi');
    assert.ok(screened.claim);
    assert.equal(args.model_authorization, AUTH);
  });

  it('keeps the owner value and records no claim', async () => {
    let { screenDelegationArguments } = await import('../../src/node/orchestration/caller-stamp.js');
    let screened = screenDelegationArguments(OWNER, { model_authorization: AUTH });
    assert.deepEqual(screened.args.model_authorization, AUTH);
    assert.equal(screened.claim, null);
  });
});
