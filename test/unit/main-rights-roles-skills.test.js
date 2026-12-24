import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { agentPrincipal } from '../../src/node/server/principal.js';
import { createRightsHarness } from './fixtures/main-rights.js';

const CARD = 'card-roles';
const SKILLS = Object.freeze({
  right: 'roles_skills',
  cardId: CARD,
  columnId: 'in-progress',
  items: ['review :  checks the diff', 'node-style'],
});
const ROLE = Object.freeze({
  right: 'roles_skills',
  cardId: CARD,
  agent: 'ui-engineer',
  reason: 'CSS only',
});
const EARLIER_ROLE = Object.freeze({
  agent: 'backend-engineer',
  reason: 'server change',
});

let harness;

beforeEach(() => {
  harness = createRightsHarness();
  harness.service.assertKnownExecuteRole = async ({ patch }) => {
    if (patch.metadata?.roleChoice?.execute.agent === 'nobody') throw new Error('role_unknown');
  };
});

afterEach(() => harness.close());

function card(id = CARD) {
  return harness.sg.get(`workflowCards/${id}`);
}

function withRole(overrides = {}) {
  return harness.readyCard(CARD, {
    metadata: {
      roleChoice: { execute: EARLIER_ROLE, audit: { agent: 'code-reviewer', reason: 'independent' } },
      skillSelections: { 'quality-audit': ['audit-checklist'] },
      note: 'kept',
    },
    ...overrides,
  });
}

function putCard(id, patch) {
  harness.sg.commit([{ op: 'set', path: `workflowCards/${id}`, value: { ...card(id), ...patch } }], 'test');
}

async function refusedReason(change) {
  let answer = await harness.call({ action: 'preview', ...change });
  assert.equal(answer.ok, false, JSON.stringify(change));
  return harness.rows().at(-1).reason;
}

describe('roles_skills right', () => {
  it('sets the skills of one stage and restores the empty selection', async () => {
    withRole();
    let applied = await harness.applied(SKILLS);
    assert.equal(applied.ok, true, applied.error);
    assert.deepEqual(card().metadata.skillSelections, {
      'quality-audit': ['audit-checklist'],
      'in-progress': ['review: checks the diff', 'node-style'],
    });
    assert.equal(card().metadata.note, 'kept');
    assert.equal((await harness.undo(applied.recordId)).ok, true);
    assert.deepEqual(card().metadata.skillSelections, { 'quality-audit': ['audit-checklist'] });
    assert.deepEqual(harness.rowKeys(), ['main_right.preview:accepted', 'main_right.apply:accepted', 'main_right.undo:accepted']);
    assert.equal(JSON.stringify(harness.rows()).includes('node-style'), false);
  });

  it('changes the executor role and restores the earlier one, the audit role untouched', async () => {
    withRole();
    let applied = await harness.applied(ROLE);
    assert.equal(applied.ok, true, applied.error);
    assert.deepEqual(card().metadata.roleChoice, {
      execute: { agent: 'ui-engineer', reason: 'CSS only' },
      audit: { agent: 'code-reviewer', reason: 'independent' },
    });
    assert.equal((await harness.undo(applied.recordId)).ok, true);
    assert.deepEqual(card().metadata.roleChoice.execute, EARLIER_ROLE);
  });

  it('refuses undo when that field changed since, and allows it when another field did', async () => {
    withRole();
    let first = await harness.applied(SKILLS);
    harness.service.updateWorkItem({ cardId: CARD, patch: { title: 'New title' } });
    assert.equal((await harness.undo(first.recordId)).ok, true);
    let second = await harness.applied(SKILLS);
    harness.service.updateWorkItem({ cardId: CARD, patch: { skillSelections: { 'in-progress': ['other'] } } });
    assert.equal((await harness.undo(second.recordId)).ok, false);
    assert.deepEqual(card().metadata.skillSelections['in-progress'], ['other']);
  });

  it('refuses an apply when the card changed after the preview, and an unknown role', async () => {
    withRole();
    let preview = await harness.call({ action: 'preview', ...SKILLS });
    harness.service.updateWorkItem({ cardId: CARD, patch: { title: 'New title' } });
    assert.equal((await harness.call({ action: 'apply', previewId: preview.previewId })).ok, false);
    assert.equal((await harness.applied({ ...ROLE, agent: 'nobody' })).ok, false);
    assert.equal(harness.rowKeys().at(-1), 'main_right.apply:failed');
    assert.equal((await harness.applied({ ...ROLE, agent: 'orchestrator' })).ok, false);
    assert.deepEqual(card().metadata.roleChoice.execute, EARLIER_ROLE);
  });
});

describe('roles_skills cannot reach the audit, the model or the limits', () => {
  it('refuses the audit stage, the release tail and unknown stages', async () => {
    withRole();
    for (let columnId of ['quality-audit', 'commit-publish', 'done', 'needs-decision', 'missing', '__proto__', null]) {
      assert.equal(await refusedReason({ ...SKILLS, columnId }), 'stage_not_open');
    }
  });

  it('refuses every other field and mixed shapes', async () => {
    withRole();
    for (let field of [
      'audit', 'stage', 'patch', 'metadata', 'modelChoice', 'model', 'provider', 'resourceGroup', 'approvalMode',
      'modelAuthorization', 'automation', 'checks', 'gates', 'principal',
    ]) {
      assert.equal(await refusedReason({ ...SKILLS, [field]: 'x' }), 'field_not_allowed');
      assert.equal(await refusedReason({ ...ROLE, [field]: 'x' }), 'field_not_allowed');
    }
    assert.equal(await refusedReason({ ...SKILLS, ...ROLE }), 'invalid_shape');
    assert.equal(await refusedReason({ ...ROLE, columnId: 'in-progress' }), 'invalid_shape');
    for (let bad of [
      { ...ROLE, agent: { audit: 'x' } },
      { ...ROLE, reason: '' },
      { ...SKILLS, items: [{ model: 'x' }] },
      { ...SKILLS, items: 'review' },
    ]) assert.equal(await refusedReason(bad), 'invalid_value');
  });

  it('refuses a role change that could move the model, and a first role, which has no undo', async () => {
    withRole({ metadata: { roleChoice: { execute: EARLIER_ROLE } } });
    putCard(CARD, { metadata: { ...card().metadata, modelChoice: { execute: { model: 'synthetic' } } } });
    assert.equal(await refusedReason(ROLE), 'model_choice');
    harness.readyCard('card-plain');
    assert.equal(await refusedReason({ ...ROLE, cardId: 'card-plain' }), 'no_previous_role');
  });

  it('refuses closed cards, running cards, the cards of MAIN and unknown cards', async () => {
    withRole();
    for (let cardId of ['missing', '__proto__', '../settings', 7, null]) {
      assert.equal(await refusedReason({ ...SKILLS, cardId }), 'unknown_card');
    }
    harness.sg.commit([{ op: 'set', path: 'workflowRuns/run-live', value: { id: 'run-live', cardId: CARD, status: 'running' } }], 'test');
    assert.equal(await refusedReason(SKILLS), 'active_run');
    harness.sg.commit([{ op: 'delete', path: 'workflowRuns/run-live' }], 'test');
    putCard(CARD, { metadata: { ...card().metadata, mainRequest: true } });
    assert.equal(await refusedReason(SKILLS), 'own_card');
    putCard(CARD, { columnId: 'done', metadata: {} });
    assert.equal(await refusedReason(SKILLS), 'card_closed');
  });

  it('keeps the card limits of the card', async () => {
    withRole({ approvalMode: 'plan', resourceGroup: 'balanced' });
    let limits = ({ approvalMode, resourceGroup, automation }) => ({ approvalMode, resourceGroup, automation });
    let before = limits(card());
    await harness.applied(SKILLS);
    await harness.applied(ROLE);
    assert.deepEqual(limits(card()), before);
  });

  it('leaves update_item of other agents as it was', () => {
    withRole();
    let principal = agentPrincipal({ slug: 'backend-engineer' });
    let result = harness.service.updateWorkItem({ cardId: CARD, patch: { metadata: { roleChoice: { execute: { agent: 'ui-engineer', reason: 'x' } } } } }, { principal });
    assert.equal(result.ok, true);
  });
});
