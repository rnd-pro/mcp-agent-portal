import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyProjectTransactions } from '../../web/services/project-transaction-messages.js';

function transaction(id) {
  return { id, targetProject: 'agent-portal:p1', operations: [] };
}

test('a transaction is dispatched once across calls that share the page set', () => {
  let dispatched = [];
  let dispatch = (event) => dispatched.push(event.detail.transaction.id);
  applyProjectTransactions({ transactions: [transaction('t-1')], projectId: 'p1', dispatch });
  applyProjectTransactions({ transactions: [transaction('t-1')], projectId: 'p1', dispatch });
  assert.deepEqual(dispatched, ['t-1']);
});

test('a caller that passes its own applied set keeps its own bookkeeping', () => {
  let dispatched = [];
  let dispatch = (event) => dispatched.push(event.detail.transaction.id);
  let own = new Set();
  applyProjectTransactions({ transactions: [transaction('t-2')], projectId: 'p1', applied: own, dispatch });
  applyProjectTransactions({ transactions: [transaction('t-2')], projectId: 'p1', applied: new Set(), dispatch });
  assert.deepEqual(dispatched, ['t-2', 't-2']);
  assert.equal(own.size, 1);
});
