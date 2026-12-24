import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createRowWriter } from '../../src/node/tracker-queue/tracker-row-writes.js';
import { awaitsOwnerReview, endStageOf } from '../../src/node/tracker-queue/review-stage.js';
import { rowReceipt } from '../../src/node/tracker-queue/tracker-continuity.js';

const NOTIFICATIONS = {
  done: 'Done by {owner}: {sessionId}',
  review: 'Work finished; waits for the owner\'s review.',
  failed: 'Failed: {reason}',
  waiting: 'Waiting: {reason}',
  decision: 'Needs decision: {reason}',
};

const FIELDS = { claim: 'claim', notification: 'notification', status: 'status', stage: 'stage' };

function createFixture({ endStatus, endAwaitsReview }) {
  let row = { claim: 'w1@inst #tok until 9999', notification: '', status: 'In progress', stage: '' };
  let saved = [];
  let source = {
    async updateRow(rowKey, patch) {
      Object.assign(row, patch);
    },
  };
  let writer = createRowWriter({
    source,
    writeChecked: (task, patch) => source.updateRow(task.rowKey, patch),
    fields: FIELDS,
    owner: 'w1',
    journal: {
      put(entry) {
        saved.push(entry);
      },
    },
    patches: {
      claimed: { status: 'In progress' },
      done: { status: endStatus },
      failed: { status: 'Failed' },
      waiting: { status: 'Waiting for user' },
    },
    notifications: NOTIFICATIONS,
    dateFormat: null,
    leaseTtlMs: 60_000,
    endAwaitsReview,
    alert() {},
    onDelivered() {},
    now: () => 1_000,
  });
  let task = { rowKey: '1', claim: { token: 'tok' }, title: 'Write', status: 'In progress', fields: {} };
  let entry = { taskId: 'T-1', token: 'tok', sessionId: 's1', reported: 'running', expiresAt: 100_000 };
  return { row, writer, task, entry, saved };
}

describe('end status rule', () => {
  it('waits for review when the end status is not an accepted done status', () => {
    assert.equal(awaitsOwnerReview('Ready for Review', { done: ['done', 'completed'] }), true);
  });

  it('keeps the direct Done mapping when the end status is accepted (case-insensitive)', () => {
    assert.equal(awaitsOwnerReview('DONE', { done: ['done', 'completed'] }), false);
    assert.equal(awaitsOwnerReview('', { done: ['done'] }), false);
  });

  it('names the stage of an awaited end', () => {
    assert.equal(endStageOf(true), 'Waiting for owner review');
    assert.equal(endStageOf(false), 'Done');
  });
});

describe('tracker row writer: end of work waits for review', () => {
  it('writes the review stage and review line, not Done or the done text, and journals the marker', async () => {
    let { row, writer, task, entry, saved } = createFixture({ endStatus: 'Ready for Review', endAwaitsReview: true });
    await writer.finish(entry, task, 'done', undefined, { finished: [] }, {});
    assert.equal(row.status, 'Ready for Review');
    assert.equal(row.stage, 'Waiting for owner review');
    assert.equal(row.notification, 'Work finished; waits for the owner\'s review.');
    assert.equal(saved.at(-1).delivery, undefined, 'the delivery record is cleared once the write is done');
    assert.equal(saved.find(item => item.delivery)?.delivery.review, true);
  });

  it('keeps Done and the done text when the end status is accepted', async () => {
    let { row, writer, task, entry, saved } = createFixture({ endStatus: 'Done', endAwaitsReview: false });
    await writer.finish(entry, task, 'done', undefined, { finished: [] }, {});
    assert.equal(row.stage, 'Done');
    assert.equal(row.notification, 'Done by w1: s1');
    assert.equal(saved.find(item => item.delivery)?.delivery.review, undefined);
  });

  it('holds an old delivery while the row still carries the claim', async () => {
    let { row, writer, task } = createFixture({ endStatus: 'Ready for Review', endAwaitsReview: true });
    let observed = await writer.recoverDelivery({
      taskId: 'T-1',
      token: 'tok',
      sessionId: 's1',
      state: 'running',
      delivery: { state: 'done', receipt: 'x', before: 'y' },
    }, task, {});
    assert.equal(observed, 'hold', 'a row that does not carry the delivery is held');
    assert.equal(row.stage, '');
  });

  it('recovers an old delivery without the review marker as Done', async () => {
    let { writer, saved } = createFixture({ endStatus: 'Done', endAwaitsReview: false });
    let claimed = { rowKey: '1', claim: { token: 'tok' }, title: 'Write', status: 'In progress', fields: { status: 'In progress', stage: '', claim: 'w1@inst #tok until 9999', notification: '' } };
    let delivered = { rowKey: '1', claim: null, title: 'Write', status: 'Done', fields: { status: 'Done', stage: 'Done', claim: '', notification: 'Done by w1: s1' } };
    let entry = {
      taskId: 'T-1',
      token: 'tok',
      sessionId: 's1',
      state: 'running',
      reported: 'running',
      expiresAt: 100_000,
      delivery: {
        state: 'done',
        before: rowReceipt(claimed, FIELDS, ['stage']),
        receipt: rowReceipt(delivered, FIELDS, ['stage']),
      },
    };
    let result = { finished: [] };
    let observed = await writer.recoverDelivery(entry, delivered, result);
    assert.equal(observed, 'done');
    let recovered = saved.at(-1);
    assert.equal(recovered.state, 'done');
    assert.equal(recovered.delivery, undefined, 'no delivery is left to recover');
    assert.equal(recovered.shown.stage, 'Done');
    assert.equal(recovered.shown.progress, 100);
    assert.deepEqual(result.finished.map(item => item.taskId), ['T-1']);
  });
});
