import { test } from 'node:test';
import assert from 'node:assert/strict';

import { childLimitRefusal } from '../../src/node/orchestration/card-limits.js';

const parent = { approvalMode: 'auto_edit', resourceGroup: 'implementation' };

test('omitted child limits inherit and pass', () => {
  assert.deepEqual(childLimitRefusal({ parent, activeGroup: 'x', child: {} }), { ok: true });
});

test('equal or narrower approval mode passes, wider is refused with the allowed value', () => {
  assert.equal(childLimitRefusal({ parent, activeGroup: 'x', child: { approvalMode: 'auto_edit' } }).ok, true);
  assert.equal(childLimitRefusal({ parent, activeGroup: 'x', child: { approvalMode: 'plan' } }).ok, true);
  let wider = childLimitRefusal({ parent, activeGroup: 'x', child: { approvalMode: 'yolo' } });
  assert.equal(wider.ok, false);
  assert.equal(wider.field, 'approvalMode');
  assert.equal(wider.allowed, 'auto_edit');
});

test('an unknown approval mode is refused', () => {
  assert.equal(childLimitRefusal({ parent, activeGroup: 'x', child: { approvalMode: 'god' } }).ok, false);
});

test('a parent without approval mode is limited by the policy ceiling, not refused', () => {
  let noParent = { approvalMode: null, resourceGroup: null };
  assert.equal(childLimitRefusal({ parent: noParent, policyMode: 'auto_edit', activeGroup: 'x', child: { approvalMode: 'plan' } }).ok, true);
  let wider = childLimitRefusal({ parent: noParent, policyMode: 'auto_edit', activeGroup: 'x', child: { approvalMode: 'yolo' } });
  assert.equal(wider.ok, false);
  assert.equal(wider.allowed, 'auto_edit');
});

test('with no ceiling at all an explicit approval mode is refused', () => {
  let noParent = { approvalMode: null, resourceGroup: null };
  assert.equal(childLimitRefusal({ parent: noParent, policyMode: null, activeGroup: 'x', child: { approvalMode: 'plan' } }).ok, false);
});

test('resource group must equal the parent group, or the active group when the parent has none', () => {
  assert.equal(childLimitRefusal({ parent, activeGroup: 'x', child: { resourceGroup: 'implementation' } }).ok, true);
  let other = childLimitRefusal({ parent, activeGroup: 'x', child: { resourceGroup: 'reasoning-heavy' } });
  assert.equal(other.ok, false);
  assert.equal(other.allowed, 'implementation');
  let noParent = { approvalMode: null, resourceGroup: null };
  assert.equal(childLimitRefusal({ parent: noParent, activeGroup: 'host', child: { resourceGroup: 'host' } }).ok, true);
  assert.equal(childLimitRefusal({ parent: noParent, activeGroup: 'host', child: { resourceGroup: 'other' } }).ok, false);
});

test('strictestMode returns the lowest known mode and ignores unknown or missing values', async () => {
  let { strictestMode } = await import('../../src/node/orchestration/card-limits.js');
  assert.equal(strictestMode(['yolo', 'plan']), 'plan');
  assert.equal(strictestMode(['auto_edit', 'yolo']), 'auto_edit');
  assert.equal(strictestMode([null, 'yolo']), 'yolo');
  assert.equal(strictestMode(['bogus', 'auto_edit']), 'auto_edit');
  assert.equal(strictestMode([null, undefined, 'bogus']), null);
});
