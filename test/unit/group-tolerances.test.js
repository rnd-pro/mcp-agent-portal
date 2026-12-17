import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupTolerances } from '../../src/node/resource-policy/group-tolerances.js';

const groups = {
  fast: { tolerances: { maxAttempts: 3 }, roles: { orchestrate: { tolerances: { maxAttempts: 8, backoffMs: 1000 } } } },
};
const options = { activeGroup: 'fast', readGroup: name => groups[name] ?? null };

test('a role tolerance overrides the group one and unset keys stay unset', () => {
  assert.deepEqual(groupTolerances('orchestrate', options), { maxAttempts: 8, backoffMs: 1000 });
  assert.deepEqual(groupTolerances('execute', options), { maxAttempts: 3 });
});

test('no active group or an unreadable one leaves the defaults', () => {
  assert.deepEqual(groupTolerances('orchestrate', { activeGroup: null }), {});
  assert.deepEqual(groupTolerances('orchestrate', { activeGroup: 'x', readGroup: () => { throw new Error('boom'); } }), {});
});
