import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createRowWriter } from '../../src/node/tracker-queue/tracker-row-writes.js';

function createFixture() {
  let row = { claim: 'w1@inst #tok until 9999', notification: '', status: 'In progress' };
  let source = {
    async updateRow(rowKey, patch) {
      Object.assign(row, patch);
    },
  };
  let writer = createRowWriter({
    source,
    fields: { claim: 'claim', notification: 'notification', status: 'status' },
    owner: 'w1',
    journal: { put() {} },
    patches: { claimed: { status: 'In progress' }, done: { status: 'Done' }, failed: { status: 'Failed' }, waiting: { status: 'Waiting for user' } },
    notifications: { waiting: 'Waiting: {reason}', decision: 'Needs decision: {reason}' },
    dateFormat: null,
    leaseTtlMs: 60_000,
    alert() {},
    onDelivered() {},
    now: () => 1_000,
  });
  let task = { rowKey: '1', claim: { token: 'tok' }, title: 'Write', status: 'In progress', fields: {} };
  let entry = { taskId: 'T-1', token: 'tok', sessionId: 's1', reported: 'running', expiresAt: 100_000 };
  return { row, writer, task, entry };
}

describe('tracker row writer: owner answer and waiting notes', () => {
  it('keeps the owner answer on the notification through a running report and lets a waiting note replace it', async () => {
    let { row, writer, task, entry } = createFixture();
    let answered = await writer.reportAnswer(entry, task, { key: 'a1', text: 'Yes, in English.' });
    assert.equal(row.notification, 'Yes, in English.');

    let waiting = await writer.reportProgress(answered, task, { state: 'waiting', kind: 'capacity', reason: 'dependency' });
    assert.equal(row.notification, 'Waiting: dependency', 'a newer waiting note replaces the answer');

    let running = await writer.reportProgress(waiting, task, { state: 'running' });
    assert.equal(row.notification, 'Yes, in English.', 'running again restores the answer, not the waiting note');
    assert.equal(row.status, 'In progress', 'a non-decision wait keeps the status');
    assert.equal(running.answeredKey, 'a1');
  });

  it('writes an answer once per key', async () => {
    let { row, writer, task, entry } = createFixture();
    let answered = await writer.reportAnswer(entry, task, { key: 'a1', text: 'First.' });
    row.notification = 'overwritten by someone else';
    let again = await writer.reportAnswer(answered, task, { key: 'a1', text: 'First.' });
    assert.equal(again, answered);
    assert.equal(row.notification, 'overwritten by someone else');
  });
});
