import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createArchivedTasks } from '../../src/node/tracker-queue/archived-tasks.js';
import { createRowWriter } from '../../src/node/tracker-queue/tracker-row-writes.js';

function createFixture() {
  let saved = [];
  let row = { claim: 'w1@inst #tok until 9999', notification: '', status: 'In progress' };
  let source = {
    async updateRow(rowKey, patch) {
      Object.assign(row, patch);
    },
  };
  let writer = createRowWriter({
    source,
    writeChecked: (task, patch) => source.updateRow(task.rowKey, patch),
    fields: { claim: 'claim', notification: 'notification', status: 'status' },
    owner: 'w1',
    journal: {
      put(entry) {
        saved.push(entry);
      },
    },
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
  return { row, writer, task, entry, source, saved };
}

describe('tracker row writer: owner answer and waiting notes', () => {
  it('keeps the last answer below a waiting note and shows it alone when the task runs again', async () => {
    let { row, writer, task, entry } = createFixture();
    let answer = { key: 'a1', text: 'Yes, in English.' };
    let answered = await writer.reportProgress(entry, task, { state: 'running', answer });
    assert.equal(row.notification, 'Yes, in English.');

    let waiting = await writer.reportProgress(answered, task, { state: 'waiting', kind: 'capacity', reason: 'dependency', answer });
    assert.equal(row.notification, 'Waiting: dependency\n\nYes, in English.');

    let running = await writer.reportProgress(waiting, task, { state: 'running', answer });
    assert.equal(row.notification, 'Yes, in English.');
    assert.equal(row.status, 'In progress', 'a non-decision wait keeps the status');
    assert.equal(running.answeredKey, 'a1');
  });

  it('shortens an answer that does not fit into the cell below the question', async () => {
    let { row, writer, task, entry } = createFixture();
    let answer = { key: 'a1', text: 'long '.repeat(9_999) };
    let answered = await writer.reportProgress(entry, task, { state: 'running', answer });
    assert.ok(row.notification.length < 50_000);
    let question = 'Which colour? '.repeat(200);
    let asked = await writer.reportProgress(answered, task, { state: 'waiting', kind: 'decision', reason: question, answer });
    assert.ok(row.notification.startsWith(`Needs decision: ${question}\n\nlong long`));
    assert.ok(row.notification.endsWith('…') && row.notification.length < 50_000);
    assert.equal(asked.answerText, answer.text, 'the journal keeps the whole answer');
    let full = 'Which font? '.repeat(5_000);
    await writer.reportProgress(asked, task, { state: 'waiting', kind: 'decision', reason: full, answer });
    assert.ok(row.notification.startsWith('Needs decision: Which font?') && row.notification.length < 50_000);
    assert.doesNotMatch(row.notification, /long/, 'the question wins');
  });

  it('knows the answer it wrote with a result that is confirmed later, on the task tab and on the history tab', async () => {
    let { row, writer, task, entry, source, saved } = createFixture();
    let write = source.updateRow;
    source.updateRow = async (rowKey, patch) => {
      await write(rowKey, patch);
      throw Object.assign(new Error('not confirmed'), { code: 'write_unconfirmed' });
    };
    let running = { ...entry, state: 'running', answeredKey: 'a0' };
    let report = { state: 'done', notification: 'Finished.', answer: { key: 'a1', text: 'First.' } };
    let result = { finished: [] };
    await assert.rejects(writer.finish(running, task, 'done', undefined, result, report), /not confirmed/);
    assert.equal(row.notification, 'Finished.\n\nFirst.');
    let delivering = saved.at(-1);
    let landed = { ...task, claim: null, status: row.status, fields: { ...row } };

    assert.equal(await writer.recoverDelivery(delivering, landed, result), 'done');
    assert.deepEqual([saved.at(-1).state, saved.at(-1).answeredKey], ['done', 'a1']);

    let archived = createArchivedTasks({
      dispatcher: {},
      fields: { status: 'status' },
      patches: { done: { status: 'Done' }, failed: { status: 'Failed' } },
      statusEvents: { cancel: [], done: ['done'] },
      journal: { put() {} },
      complete: writer.complete,
      applyOwnerStatus: async item => item,
      alert() {},
    });
    assert.equal(await archived.close(delivering, landed, result), true);
    assert.equal(saved.at(-1).answeredKey, 'a1');
    await archived.close(delivering, { ...landed, fields: {} }, result);
    assert.equal(saved.at(-1).answeredKey, 'a0', 'a result that never arrived showed no answer');
  });

  it('writes an answer once per key', async () => {
    let { row, writer, task, entry } = createFixture();
    let report = { state: 'running', answer: { key: 'a1', text: 'First.' } };
    let answered = await writer.reportProgress(entry, task, report);
    row.notification = 'overwritten by someone else';
    let again = await writer.reportProgress(answered, task, report);
    assert.equal(again, answered);
    assert.equal(row.notification, 'overwritten by someone else');
  });

  it('ends the answer with the receipt for an edit of the row, not with another receipt', async () => {
    let { row, writer, task, entry } = createFixture();
    let report = { state: 'running', answer: { key: 'a1', text: 'First.' } };
    let answered = await writer.reportProgress(entry, task, report);
    let paused = await writer.acknowledge(answered, task, 'Paused.', false);
    assert.equal(row.notification, 'Paused.\n\nFirst.');
    let edited = await writer.acknowledge(paused, task, 'Revision 2 acknowledged.', true);
    assert.equal(row.notification, 'Revision 2 acknowledged.');
    await writer.reportProgress(edited, task, { ...report, state: 'waiting', kind: 'capacity', reason: 'capacity' });
    assert.equal(row.notification, 'Waiting: capacity');
  });

  it('ends the answer only with a reply on a card whose question stood beside it', async () => {
    let { row, writer, task, entry } = createFixture();
    let answer = { key: 'a1', text: 'First.' };
    let asks = (asking, replies = {}) => ({ state: 'waiting', kind: 'decision', reason: asking.join(' and '), asking, replies, answer });
    let runs = (replies, asking = []) => ({ state: 'running', asking, replies, answer });
    let shown = await writer.reportProgress(entry, task, runs({ main: 'r1' }));
    shown = await writer.reportProgress(shown, task, runs({ main: 'r2' }));
    assert.equal(row.notification, 'First.', 'no question stood beside it');
    shown = await writer.reportProgress(shown, task, asks(['main', 'a'], { main: 'r2' }));
    let other = await writer.reportProgress(shown, task, asks(['main', 'a'], { main: 'r2', b: 'r3' }));
    assert.equal(row.notification, 'Needs decision: main and a\n\nFirst.', 'a comment on another card');
    let withdrawn = await writer.reportProgress(other, task, runs({ main: 'r2', b: 'r3' }));
    await writer.reportProgress(withdrawn, task, runs({ main: 'r4', b: 'r3' }));
    assert.equal(row.notification, 'First.', 'the question was gone before the reply');
    let hidden = await writer.reportProgress(other, task, runs({ main: 'r2', b: 'r3' }, ['main', 'a']));
    assert.equal(row.notification, 'First.');
    await writer.reportProgress(hidden, task, runs({ main: 'r2', b: 'r3', a: 'r5' }));
    assert.equal(row.notification, '', 'the reply to a question a running turn hid');
  });
});

describe('tracker row writer: progress, stage and last update', () => {
  const NOW = 1_000_000;
  const LAST_UPDATE = new Date(NOW).toISOString();
  const MAPPED = {
    claim: 'claim',
    notification: 'notification',
    status: 'status',
    progress: 'progress',
    stage: 'stage',
    lastUpdate: 'lastUpdate',
  };

  function createSnapshotFixture(fields = MAPPED) {
    let row = {
      claim: 'w1@inst #tok until 9999',
      notification: '',
      status: 'Execute',
      progress: '40%',
      stage: 'Execute: API',
      lastUpdate: '',
    };
    let writes = [];
    let source = {
      async updateRow(rowKey, patch) {
        writes.push(patch);
        Object.assign(row, patch);
      },
    };
    let writer = createRowWriter({
      writeChecked: (task, patch) => source.updateRow(task.rowKey, patch),
      source,
      fields,
      owner: 'w1@inst',
      journal: { put() {} },
      patches: {
        claimed: { status: 'Execute' },
        done: { status: 'Done' },
        failed: { status: 'Failed' },
        waiting: { status: 'Waiting for user' },
      },
      notifications: {
        done: 'Done by {owner}',
        failed: 'Failed: {reason}',
        waiting: 'Waiting: {reason}',
        decision: 'Needs decision: {reason}',
      },
      dateFormat: 'iso',
      leaseTtlMs: 60_000,
      alert() {},
      onDelivered() {},
      now: () => NOW,
    });
    let task = {
      rowKey: '1',
      claim: { token: 'tok', owner: 'w1@inst', expiresAt: 9999 },
      title: 'Write',
      status: 'Execute',
      fields: {},
    };
    let entry = {
      taskId: 'T-1',
      token: 'tok',
      sessionId: 's1',
      reported: 'running',
      shown: { progress: 40, stage: 'Execute: API' },
      expiresAt: 100_000,
    };
    return { row, writes, writer, task, entry };
  }

  const RESULT = { claimed: [], finished: [], skipped: [], events: [] };

  it('writes a changed progress and stage with the last update in one write', async () => {
    let { writes, writer, task, entry } = createSnapshotFixture();
    let updated = await writer.reportProgress(entry, task, { state: 'running', progress: 75, stage: 'Audit: Tests' });
    assert.deepEqual(writes, [{ progress: '75%', stage: 'Audit: Tests', lastUpdate: LAST_UPDATE }]);
    assert.equal(updated.shown.progress, 75);
  });

  it('writes nothing on an idle poll', async () => {
    let { writes, writer, task, entry } = createSnapshotFixture();
    let polled = await writer.reportProgress(entry, task, { state: 'running', progress: 40, stage: 'Execute: API' });
    assert.equal(polled, entry);
    assert.equal(writes.length, 0);
  });

  it('writes no progress, stage or last update when their fields are unmapped', async () => {
    let { writes, writer, task, entry } = createSnapshotFixture({
      claim: 'claim',
      notification: 'notification',
      status: 'status',
      progress: '',
      stage: '',
      lastUpdate: '',
    });
    let updated = await writer.reportProgress(entry, task, { state: 'running', progress: 75, stage: 'Audit: Tests' });
    assert.equal(writes.length, 0);
    assert.equal(updated.shown.stage, 'Audit: Tests');
  });

  it('writes the last update in the claim renewal', async () => {
    let { writes, writer, task, entry } = createSnapshotFixture();
    let renewed = await writer.renewClaim({ ...entry, expiresAt: NOW + 1_000 }, task);
    assert.equal(renewed, 'renewed');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].lastUpdate, LAST_UPDATE);
    assert.match(writes[0].claim, /^w1@inst #tok until /);
  });

  it('writes 100% and the done stage on finish', async () => {
    let { row, writer, task, entry } = createSnapshotFixture();
    await writer.finish(entry, task, 'done', undefined, RESULT);
    assert.equal(row.progress, '100%');
    assert.equal(row.stage, 'Done');
  });

  it('delivers only recorded commit ids alongside the final answer in the same write', async () => {
    let ids = ['a'.repeat(40), 'b'.repeat(40)].join(', ');
    for (let [mapping, header, commitId, expected] of [
      [undefined, 'Git commit ID', ids, ids],
      ['Revision', 'Revision', ids, ids],
      [undefined, 'Git commit ID', '', ''],
      [undefined, 'Git commit ID', undefined, undefined],
      ['', 'Git commit ID', ids, undefined],
      [undefined, 'Other', ids, undefined],
    ]) {
      let { writes, writer, task, entry } = createSnapshotFixture({ ...MAPPED, commitId: mapping });
      task.fields[header] = 'prior';
      let report = { notification: 'Final decision', output: 'Answer', commitId };
      await writer.finish(entry, task, 'done', undefined, RESULT, report);
      assert.equal(writes.length, 1);
      assert.equal(writes[0][header], expected);
      assert.equal(writes[0].notification, 'Final decision');
      assert.equal(writes[0].progress, '100%');
    }
  });

  it('keeps a failed task at its last percentage and says it failed', async () => {
    let { row, writer, task, entry } = createSnapshotFixture();
    await writer.finish(entry, task, 'failed', 'session_missing', RESULT);
    assert.equal(row.progress, '40%');
    assert.equal(row.stage, 'Failed: session_missing');
  });

  it('shows a pause as its stage once', async () => {
    let { writes, writer, task, entry } = createSnapshotFixture();
    let paused = await writer.reportPause(entry, task);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].stage, 'Paused by owner');
    assert.equal(writes[0].progress, undefined);
    await writer.reportPause(paused, task);
    assert.equal(writes.length, 1);
  });
});
