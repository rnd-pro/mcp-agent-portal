import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardHarness } from './fixtures/orchestration-board.js';

const APPROVAL = { approvedBy: 'owner', reason: 'approved for this card' };
const OWNER = { caller: { type: 'owner_page', name: 'owner', taskId: null, runId: null } };
const NO_CALLER = {};

let harness;

beforeEach(() => {
  harness = createBoardHarness();
});

afterEach(async () => {
  await harness.close();
  harness.remove();
  harness = null;
});

describe('a model authorization is stored only for a verified owner page', () => {
  it('drops an authorization on create and update when the caller is missing', async () => {
    let created = await harness.service.createWorkItem({
      id: 'no-caller',
      title: 'no caller',
      projectId: 'site',
      acceptanceCriteria: ['Done'],
      modelAuthorization: APPROVAL,
    }, NO_CALLER);
    assert.equal(harness.service.getCard('no-caller').modelAuthorization ?? null, null);
    assert.deepEqual(created.deniedRightsFields, ['modelAuthorization']);

    harness.readyCard('no-caller-update', { columnId: 'ready' });
    let updated = await harness.service.updateWorkItem({
      cardId: 'no-caller-update',
      patch: { modelAuthorization: APPROVAL, priority: 'high' },
    }, NO_CALLER);
    assert.equal(harness.service.getCard('no-caller-update').modelAuthorization ?? null, null);
    assert.equal(harness.service.getCard('no-caller-update').priority, 'high');
    assert.deepEqual(updated.deniedRightsFields, ['modelAuthorization']);
  });

  it('stores the authorization for an owner page and keeps it on an unrelated update', async () => {
    harness.readyCard('owner-card', { columnId: 'ready' });
    await harness.service.updateWorkItem({
      cardId: 'owner-card',
      patch: { modelAuthorization: APPROVAL },
    }, OWNER);
    assert.deepEqual(harness.service.getCard('owner-card').modelAuthorization, APPROVAL);

    let other = await harness.service.updateWorkItem({
      cardId: 'owner-card',
      patch: { priority: 'high' },
    }, NO_CALLER);
    assert.deepEqual(harness.service.getCard('owner-card').modelAuthorization, APPROVAL);
    assert.equal(other.deniedRightsFields, undefined);
  });

  it('does not store an authorization from a decompose call without a caller, and stores it for an owner page', async () => {
    harness.readyCard('split-parent', { columnId: 'in-progress' });
    await harness.service.decomposeWorkItem({
      cardId: 'split-parent',
      children: [{ id: 'split-no-caller', title: 'child', acceptanceCriteria: ['Done'], modelAuthorization: APPROVAL }],
    }, NO_CALLER);
    assert.equal(harness.service.getCard('split-no-caller').modelAuthorization ?? null, null);

    await harness.service.decomposeWorkItem({
      cardId: 'split-parent',
      children: [{ id: 'split-owner', title: 'child', acceptanceCriteria: ['Done'], modelAuthorization: APPROVAL }],
    }, OWNER);
    assert.deepEqual(harness.service.getCard('split-owner').modelAuthorization, APPROVAL);
  });
});
