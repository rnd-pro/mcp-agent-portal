import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createAcceptanceDisplay } from '../../src/node/tracker-queue/tracker-acceptance.js';
import { DEFAULT_NOTIFICATIONS } from '../../src/node/tracker-queue/tracker-rows.js';

const REVIEW = 'Work finished; waits for the owner\'s review.';
const FIELDS = {
  stage: 'Stage',
  notification: 'Notification',
  claim: 'Claim',
  lastUpdate: 'Last Update',
};
const STATUS_EVENTS = {
  done: ['done', 'completed'],
  cancel: ['rejected', 'cancelled'],
};

function fixture({ status = 'Done', stage = 'Waiting for owner review', notification, entry = {}, writeError = null, assignee = 'w1' } = {}) {
  let row = {
    status,
    fields: {
      Stage: stage,
      Notification: notification ?? `${REVIEW}\nCommit: abc`,
      Claim: '',
      'Last Update': 'old',
    },
    claim: null,
    taskId: 'T-1',
    assignee,
  };
  let writes = [];
  let journalEntry = {
    taskId: 'T-1',
    state: 'done',
    sessionId: 's1',
    shown: {
      progress: 100,
      stage: 'Waiting for owner review',
    },
    ...entry,
  };
  let journal = {
    get: () => journalEntry,
    put: (value) => {
      journalEntry = value;
    },
    openWrite: () => undefined,
  };
  let display = createAcceptanceDisplay({
    fields: FIELDS,
    statusEvents: STATUS_EVENTS,
    notifications: {
      ...DEFAULT_NOTIFICATIONS,
    },
    owner: 'w1',
    journal,
    writeRow: async (task, patch) => {
      if (writeError) throw writeError;
      writes.push(patch);
      Object.assign(row.fields, Object.fromEntries(Object.entries(patch).map(([k, v]) => [{ stage: 'Stage', notification: 'Notification' }[k] ?? k, v])));
    },
    snapshotPatch: () => ({ 'Last Update': 'now' }),
    assignedHere: task => task.assignee === 'w1',
    now: () => 5,
  });
  return {
    row,
    writes,
    display,
    journal,
    get entry() {
      return journalEntry;
    },
  };
}

describe('owner acceptance on the row', () => {
  it('turns the review stage and line into Done and keeps the commit line, once', async () => {
    let { row, writes, display, journal } = fixture();
    assert.equal(await display.show(row), 'done');
    assert.equal(row.fields.Stage, 'Done');
    assert.equal(row.fields.Notification, 'Done by w1: s1\nCommit: abc');
    assert.equal(writes.length, 1);
    assert.deepEqual(Object.keys(writes[0]).sort(), ['Last Update', 'Notification', 'Stage']);
    assert.equal(journal.get('T-1').shown.stage, 'Done');
    await display.show(row);
    assert.equal(writes.length, 1, 'a second poll writes nothing');
  });

  it('never writes status, claim or a finish date', async () => {
    let { row, writes, display } = fixture();
    await display.show(row);
    for (let patch of writes) {
      assert.equal('status' in patch, false);
      assert.equal('Finished' in patch, false);
      assert.equal('Claim' in patch, false);
    }
  });

  it('writes Cancelled and the cancel text for a cancel status', async () => {
    let { row, display, journal } = fixture({ status: 'rejected' });
    assert.equal(await display.show(row), 'done');
    assert.equal(row.fields.Stage, 'Cancelled');
    assert.equal(row.fields.Notification, 'Cancelled by the owner.\nCommit: abc');
    assert.equal(journal.get('T-1').shown.stage, 'Cancelled');
  });

  it('leaves a stage and a message that the owner typed', async () => {
    let { row, writes, display } = fixture({ stage: 'Waiting for the team', notification: 'My own note' });
    await display.show(row);
    assert.deepEqual(writes, []);
    assert.equal(row.fields.Stage, 'Waiting for the team');
    assert.equal(row.fields.Notification, 'My own note');
  });

  it('keeps the journal unchanged when the write fails, so the next poll retries', async () => {
    let failing = Object.assign(new Error('row changed'), { code: 'row_changed' });
    let { row, display, journal } = fixture({ writeError: failing });
    assert.equal(await display.show(row), 'retry');
    assert.equal(journal.get('T-1').shown.stage, 'Waiting for owner review');
  });

  it('records only the journal after a restart between the row write and the journal record', async () => {
    let { row, writes, display, journal } = fixture({ stage: 'Done', notification: 'Done by w1: s1\nCommit: abc' });
    assert.equal(await display.show(row), 'done');
    assert.deepEqual(writes, []);
    assert.equal(journal.get('T-1').shown.stage, 'Done');
  });

  it('does nothing for an open claim or a direct Done entry', async () => {
    let claimed = fixture();
    claimed.row.claim = { token: 't' };
    assert.equal(await claimed.display.show(claimed.row), null);

    let direct = fixture({ entry: { shown: { progress: 100, stage: 'Done' } } });
    assert.equal(await direct.display.show(direct.row), null);
    assert.deepEqual(direct.writes, []);
  });

  it('leaves the row and the journal of a task that another agent holds now', async () => {
    let { row, writes, display, journal } = fixture({ assignee: 'w2' });
    assert.equal(await display.show(row), null);
    assert.deepEqual(writes, []);
    assert.equal(row.fields.Stage, 'Waiting for owner review');
    assert.equal(journal.get('T-1').shown.stage, 'Waiting for owner review');
  });
});
