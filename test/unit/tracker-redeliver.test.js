import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWriteCheck, displacedReport, judgeWrite } from '../../src/node/tracker-queue/row-check.js';
import { WriteUnconfirmedError } from '../../src/node/tracker-queue/task-sources.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { createInstallationClock } from './fixtures/fake-google-sheets.js';
import { trackerBudget } from './fixtures/tracker-host.js';

// A tracker row the queue finished as failed. The board later closes the card as delivered; the queue corrects
// the row to Done once, through the journal entry it owns, without claiming or running the task again.
describe('tracker queue re-delivery of a finished-as-failed task', () => {
  let tmpDir;
  let stateDir;
  let records;
  let source;
  let delivered;
  let journalPath;

  function writeJournal(entry) {
    fs.writeFileSync(journalPath, JSON.stringify({ tasks: { 'T-1': entry } }));
  }

  function failedEntry(overrides = {}) {
    return {
      taskId: 'T-1',
      rowKey: '1',
      state: 'failed',
      sessionId: 'card-1',
      revision: 1,
      reason: 'run failed',
      ...overrides,
    };
  }

  function queue(options = {}) {
    return createTrackerQueue({
      source,
      dispatcher: {
        async start() {
          throw new Error('a re-delivery never starts a task');
        },
        async status() {
          return 'unknown';
        },
        delivered(delivery) {
          delivered.push(delivery);
        },
      },
      workerId: 'worker-1',
      installationId: 'inst-a',
      stateDir,
      settleMs: 40,
      maxWriteLagMs: 20,
      donePatch: { status: 'Done' },
      failedPatch: { status: 'Failed' },
      fields: { output: 'output', notification: 'notification', progress: 'progress', stage: 'stage', lastUpdate: 'lastUpdate' },
      ...options,
    });
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-redeliver-'));
    stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(stateDir);
    let sourceKey = crypto.createHash('sha256').update('memory:redeliver').digest('hex').slice(0, 12);
    journalPath = path.join(stateDir, `${sourceKey}.json`);
    records = [{ id: 'T-1', title: 'Task', assignee: 'worker-1', status: 'Failed', claim: '', notification: 'Failed: run failed' }];
    source = {
      id: 'memory:redeliver',
      async listRows() {
        return records.map((record, index) => ({ rowKey: String(index + 1), fields: { ...record } }));
      },
      async updateRow(rowKey, patch) {
        Object.assign(records[Number(rowKey) - 1], patch);
      },
    };
    delivered = [];
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes the Done result once, delivers the done state once, and a second call is a no-op', async () => {
    writeJournal(failedEntry());
    let tracker = queue();

    let first = await tracker.redeliver({ taskId: 'T-1', sessionId: 'card-1', output: 'Board b, card card-1' });
    let second = await tracker.redeliver({ taskId: 'T-1', sessionId: 'card-1', output: 'Board b, card card-1' });

    assert.deepEqual(first, { ok: true, idempotent: false });
    assert.deepEqual(second, { ok: true, idempotent: true });
    assert.equal(records[0].status, 'Done');
    assert.equal(records[0].output, 'Board b, card card-1');
    assert.match(records[0].notification, /^Done by /);
    assert.equal(delivered.length, 1, 'the delivery is recorded once');
    assert.equal(delivered[0].state, 'done');
    assert.equal(delivered[0].sessionId, 'card-1');
  });

  it('shows 100% Done and a fresh last update on the row and in the journal', async () => {
    records[0] = {
      ...records[0],
      progress: '40%',
      stage: 'Failed: run failed',
      lastUpdate: '2000-01-01 00:00',
    };
    writeJournal(failedEntry({ shown: { progress: 40, stage: 'Failed: run failed' } }));
    let tracker = queue({ dateFormat: 'datetime' });

    await tracker.redeliver({ taskId: 'T-1', sessionId: 'card-1', output: 'done' });

    assert.equal(records[0].progress, '100%');
    assert.equal(records[0].stage, 'Done');
    assert.match(records[0].lastUpdate, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.notEqual(records[0].lastUpdate, '2000-01-01 00:00');
    let journaled = JSON.parse(fs.readFileSync(journalPath, 'utf8')).tasks['T-1'];
    assert.deepEqual(journaled.shown, { progress: 100, stage: 'Done' });
  });

  it('records a delivery whose write was not confirmed once the next poll finds it, without a second write', async () => {
    writeJournal(failedEntry());
    let writes = 0;
    let store = source.updateRow;
    source.updateRow = async (rowKey, patch, guard, identity) => {
      let rows = await source.listRows();
      await store(rowKey, patch);
      writes += 1;
      throw new WriteUnconfirmedError(createWriteCheck({ rowKey, patch, guard, identity, rows }));
    };
    let tracker = queue();
    let args = { taskId: 'T-1', sessionId: 'card-1', output: 'Board b, card card-1' };

    assert.deepEqual(await tracker.redeliver(args), { ok: false, reason: 'write_unconfirmed' });
    assert.equal(delivered.length, 0);
    await tracker.poll();
    assert.deepEqual(await tracker.redeliver(args), { ok: true, idempotent: true });

    assert.equal(delivered.length, 1);
    assert.equal(writes, 1);
  });

  // The write is stored and its answer lost; the row may then go to the history tab.
  function loseAnswer() {
    let store = source.updateRow;
    source.updateRow = async (rowKey, patch, guard, identity) => {
      let rows = await source.listRows();
      await store(rowKey, patch);
      throw new WriteUnconfirmedError(createWriteCheck({ rowKey, patch, guard, identity, rows }));
    };
  }

  it('says that a write without an answer may not have been stored when its row moved', () => {
    let row = (rowKey, id) => ({ rowKey, fields: { id, status: 'Failed' } });
    let check = createWriteCheck({
      rowKey: '1',
      identity: { id: 'id' },
      patch: { status: 'Done' },
      guard: { id: 'T-1' },
      rows: [row('1', 'T-1'), row('2', 'T-2')],
    });
    let messageOf = write => displacedReport(judgeWrite(write, [row('1', 'T-2'), row('2', 'T-1')]), write).summary;
    assert.match(messageOf({ ...check, unanswered: true }), /may not have been stored/);
    assert.doesNotMatch(messageOf(check), /may not have been stored/);
  });

  it('closes an unconfirmed delivery whose recording fails, and the polls go on', async () => {
    writeJournal(failedEntry());
    loseAnswer();
    let alerts = [];
    let started = [];
    let tracker = queue({
      dispatcher: {
        async start(task) {
          started.push(task.taskId);
          return { sessionId: 'card-2' };
        },
        status: async () => 'running',
        async delivered() {
          throw new Error('the board refused');
        },
      },
      readBudget: trackerBudget,
      ...createInstallationClock(),
      onAlert: alert => alerts.push(alert.reason),
    });
    await tracker.redeliver({ taskId: 'T-1', sessionId: 'card-1', output: 'Board b, card card-1' });
    source.updateRow = async (rowKey, patch) => Object.assign(records[Number(rowKey) - 1], patch);
    records.push({ id: 'T-2', title: 'Ready', assignee: 'worker-1', status: 'New', claim: '' });

    await tracker.poll();
    await tracker.poll();

    assert.deepEqual(alerts, ['write_unconfirmed', 'delivery_not_recorded']);
    assert.deepEqual(started, ['T-2']);
    assert.equal(JSON.parse(fs.readFileSync(journalPath, 'utf8')).writes, undefined);
  });

  it('reports a delivery that was never written once its row is on the history tab', async () => {
    writeJournal(failedEntry());
    source.updateRow = async (rowKey, patch, guard, identity) => {
      let rows = await source.listRows();
      throw new WriteUnconfirmedError(createWriteCheck({ rowKey, patch, guard, identity, rows }));
    };
    let alerts = [];
    let tracker = queue({ onAlert: alert => alerts.push(alert.reason) });
    await tracker.redeliver({ taskId: 'T-1', sessionId: 'card-1', output: 'Board b, card card-1' });
    let history = { name: 'History', configured: true, state: 'read', columns: ['id'], rows: [] };
    history.rows = records.splice(0, 1).map(fields => ({ rowKey: '2', fields }));
    source.listWithHistory = async () => ({ rows: await source.listRows(), history });

    await tracker.poll();
    await tracker.poll();

    assert.deepEqual(alerts, ['write_unconfirmed', 'write_dropped']);
    assert.equal(delivered.length, 0);
  });

  it('records an unconfirmed delivery from the history tab once it can be read', async () => {
    writeJournal(failedEntry());
    loseAnswer();
    let history = { name: 'History', configured: true, state: 'read', columns: ['id'], rows: [] };
    source.listWithHistory = async () => ({ rows: await source.listRows(), history });
    let tracker = queue();
    await tracker.redeliver({ taskId: 'T-1', sessionId: 'card-1', output: 'Board b, card card-1' });
    let [row] = records.splice(0, 1);
    history = { ...history, state: 'unreadable' };
    await tracker.poll();
    assert.equal(delivered.length, 0);

    history = { ...history, state: 'read', rows: [{ rowKey: '2', fields: row }] };
    await tracker.poll();
    await tracker.poll();

    assert.equal(delivered.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(journalPath, 'utf8')).tasks['T-1'].state, 'done');
  });

  it('refuses to re-deliver an entry that is not finished as failed, and writes nothing', async () => {
    writeJournal(failedEntry({ state: 'running' }));
    let tracker = queue();

    let result = await tracker.redeliver({ taskId: 'T-1', sessionId: 'card-1' });

    assert.deepEqual(result, { ok: false, reason: 'not_failed' });
    assert.equal(records[0].status, 'Failed');
    assert.equal(delivered.length, 0);
  });

  it('refuses a session that does not own the journal entry', async () => {
    writeJournal(failedEntry());
    let tracker = queue();

    let result = await tracker.redeliver({ taskId: 'T-1', sessionId: 'other-card' });

    assert.deepEqual(result, { ok: false, reason: 'no_entry' });
    assert.equal(records[0].status, 'Failed');
  });
});
