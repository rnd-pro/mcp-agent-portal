import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWorkspaceService } from '../../src/node/google-workspace/workspace-service.js';
import { createServiceRegistry } from '../../src/node/plugins/plugin-services.js';
import '../../src/node/tracker-queue/google-sheets-source.js';
import { createTaskSource } from '../../src/node/tracker-queue/task-sources.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { createRowEndCheck } from '../../src/node/tracker-queue/row-end.js';
import { stateDisagreement, stateRulesOf } from '../../src/node/tracker-queue/row-state.js';
import { trackerBudget } from './fixtures/tracker-host.js';
import { createFakeGoogle, createInstallationClock, createMemorySecrets, signInFake } from './fixtures/fake-google-sheets.js';

const SPREADSHEET_ID = 'test-spreadsheet';
const SHEET = 'Agent tasks';
const HEADER = ['Task ID', 'Agent ID', 'Status', 'Task', 'Details', 'Claim', 'Session', 'Started', 'Finished', 'Notification', 'Output', 'Stage'];
const FIELDS = {
  id: 'Task ID',
  assignee: 'Agent ID',
  status: 'Status',
  title: 'Task',
  description: 'Details',
  claim: 'Claim',
  session: 'Session',
  startedAt: 'Started',
  finishedAt: 'Finished',
  notification: 'Notification',
  output: 'Output',
  stage: 'Stage',
};
const FORMATS = {
  Started: 'datetime',
  Finished: 'datetime',
};
const REVIEW_TEXT = 'Work finished; waits for the owner\'s review.';

function taskRow(values) {
  return HEADER.map(name => values[name] ?? '');
}

function dispatcher() {
  return {
    async start(task) {
      return {
        sessionId: `session-${task.taskId}`,
      };
    },
    async status() {
      return 'done';
    },
  };
}

describe('review end of work on the queue', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-review-queue-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  function setup(grid) {
    let google = createFakeGoogle({
      spreadsheetId: SPREADSHEET_ID,
      sheet: SHEET,
      grid,
      formats: FORMATS,
    });
    let secrets = createMemorySecrets();
    let workspace = createWorkspaceService({
      dir: path.join(tmpDir, 'google-workspace'),
      fetch: google.fetch,
      secrets,
    });
    signInFake(workspace.account, secrets, google);
    let services = createServiceRegistry();
    services.provide('googleWorkspace', workspace);
    let source = createTaskSource({
      type: 'google-sheets',
      spreadsheetId: SPREADSHEET_ID,
      sheet: SHEET,
      access: 'rest',
    }, {
      services,
    });
    return {
      google,
      source,
    };
  }

  function queueFor(source, overrides = {}) {
    return createTrackerQueue({
      readBudget: trackerBudget,
      source,
      dispatcher: overrides.dispatcher ?? dispatcher(),
      workerId: 'worker-1',
      installationId: 'inst-a',
      stateDir: path.join(tmpDir, 'state-inst-a'),
      fields: FIELDS,
      settleMs: 60,
      maxWriteLagMs: 30,
      ...createInstallationClock(),
      claimedPatch: {
        Status: 'In progress',
      },
      donePatch: {
        Status: 'Ready for Review',
      },
      statusEvents: {
        done: ['done', 'completed'],
      },
      notifications: {
        review: REVIEW_TEXT,
      },
      ...overrides,
    });
  }

  function newRow() {
    return taskRow({
      'Agent ID': 'worker-1',
      'Status': 'New',
      'Task': 'Rotate the logs',
      'Details': 'Keep a week.',
    });
  }

  it('shows the review stage and text, not Done, when the end status awaits review', async () => {
    let { google, source } = setup([HEADER, newRow()]);
    let queue = queueFor(source);
    await queue.poll();
    await queue.poll();
    let [row] = google.records();
    assert.equal(row.Status, 'Ready for Review');
    assert.equal(row.Stage, 'Waiting for owner review');
    assert.equal(row.Notification, REVIEW_TEXT);
    assert.equal(row.Stage === 'Done', false);
    assert.equal(row.Notification.startsWith('Done by'), false);
  });

  it('keeps the finish date unchanged when the owner then sets Done', async () => {
    let { google, source } = setup([HEADER, newRow()]);
    let queue = queueFor(source);
    await queue.poll();
    await queue.poll();
    let finished = google.state.grid[1][8];
    let row = google.records()[0];
    google.state.grid[1][2] = 'Done';
    await queue.poll();
    let after = google.records()[0];
    assert.equal(after.Stage, 'Done');
    assert.equal(after.Notification.startsWith('Done by'), true);
    assert.equal(google.state.grid[1][8], finished, 'the finish date is not rewritten on acceptance');
    assert.ok(row.Finished !== undefined);
  });

  it('shows Done on a row whose card is closed, with the finish date unchanged', async () => {
    let { google, source } = setup([HEADER, newRow()]);
    let card = {
      closed: false,
    };
    let base = dispatcher();
    let closable = {
      ...base,
      locate: (task, sessionId) => ({
        card: {
          sessionId: sessionId ?? `session-${task.taskId}`,
          closed: card.closed,
        },
        problem: null,
      }),
    };
    let queue = queueFor(source, {
      dispatcher: closable,
    });
    await queue.poll();
    await queue.poll();
    card.closed = true;
    let finished = google.state.grid[1][8];
    google.state.grid[1][2] = 'Done';
    await queue.poll();
    let [row] = google.records();
    assert.equal(row.Stage, 'Done');
    assert.match(row.Notification, /^Done by /);
    assert.equal(google.state.grid[1][8], finished, 'the finish date is not rewritten');
    let writes = google.state.writes.length;
    await queue.poll();
    assert.equal(google.state.writes.length, writes, 'a further poll writes nothing');
  });

  it('writes nothing more on a further poll after acceptance', async () => {
    let { google, source } = setup([HEADER, newRow()]);
    let queue = queueFor(source);
    await queue.poll();
    await queue.poll();
    google.state.grid[1][2] = 'Done';
    await queue.poll();
    let writes = google.state.writes.length;
    await queue.poll();
    assert.equal(google.state.writes.length, writes);
  });

  it('shows Done directly when the end status is mapped to Done', async () => {
    let { google, source } = setup([HEADER, newRow()]);
    let queue = queueFor(source, {
      donePatch: {
        Status: 'Done',
      },
    });
    await queue.poll();
    await queue.poll();
    let [row] = google.records();
    assert.equal(row.Stage, 'Done');
    assert.match(row.Notification, /^Done by /);
  });

  it('keeps the poll going when the acceptance display write of a row fails', async () => {
    let { google, source } = setup([HEADER, newRow()]);
    let queue = queueFor(source);
    await queue.poll();
    await queue.poll();
    google.state.grid[1][2] = 'Done';
    google.state.failNextWrite = {
      status: 500,
      stored: false,
    };
    let logged = [];
    let error = console.error;
    console.error = message => logged.push(String(message));
    try {
      await queueFor(source).poll();
    } finally {
      console.error = error;
    }
    assert.equal(logged.length > 0, true, 'the unconfirmed write is reported, not silent');
    assert.equal(google.records()[0].Stage, 'Waiting for owner review', 'the failed display is retried later');
    await queueFor(source).poll();
    assert.equal(google.records()[0].Stage, 'Done');
  });
  it('writes nothing and raises no error when the accepted row was moved to the history tab', async () => {
    let { google, source } = setup([HEADER, newRow()]);
    let queue = queueFor(source);
    await queue.poll();
    await queue.poll();
    let row = google.state.grid[1];
    google.state.grid = [HEADER];
    google.state.history = [HEADER, [...row.slice(0, 2), 'Done', ...row.slice(3)]];
    let before = google.state.writes.length;
    await queueFor(source).poll();
    assert.equal(google.state.writes.length, before, 'the history tab is not written on acceptance');
  });

  it('recovers a review end after a restart as review, not Done', async () => {
    let { google, source } = setup([HEADER, newRow()]);
    await queueFor(source).poll();
    await queueFor(source).poll();
    await queueFor(source).poll();
    let [row] = google.records();
    assert.equal(row.Status, 'Ready for Review');
    assert.equal(row.Stage, 'Waiting for owner review');
    assert.equal(row.Notification, REVIEW_TEXT);
  });

  it('does not rewrite an old row whose delivery says Done by, when nothing is pending', async () => {
    let oldRow = taskRow({
      'Task ID': 'T-OLD',
      'Agent ID': 'worker-1',
      'Status': 'Ready for Review',
      'Task': 'Rotate the logs',
      'Notification': 'Done by worker-1. Commit: abc123',
      'Stage': 'Done',
      'Started': '2026-12-20 10:00:00',
      'Finished': '2026-12-20 10:05:00',
    });
    let { google, source } = setup([HEADER, oldRow]);
    let queue = queueFor(source);
    await queue.poll();
    await queue.poll();
    assert.equal(google.state.writes.length, 0, 'the old row is recognised and not written');
    assert.equal(google.records()[0].Stage, 'Done');
  });

  it('starts a new review round when the owner reopens an accepted task', async () => {
    let { google, source } = setup([HEADER, newRow()]);
    let queue = queueFor(source);
    await queue.poll();
    await queue.poll();
    google.state.grid[1][2] = 'Done';
    await queue.poll();
    let firstFinish = google.state.grid[1][8];
    google.state.grid[1][2] = 'New';
    let later = createInstallationClock();
    let laterQueue = () => queueFor(source, {
      now: () => later.now() + 3600000,
      sleep: later.sleep,
    });
    await laterQueue().poll();
    await laterQueue().poll();
    let after = google.records()[0];
    assert.equal(after.Status, 'Ready for Review');
    assert.equal(after.Stage, 'Waiting for owner review');
    assert.notEqual(google.state.grid[1][8], firstFinish, 'the new round writes its own finish date');
  });

  it('knows a task as over only while the owner\'s last status in the sheet says so', async () => {
    let { google, source } = setup([HEADER, newRow()]);
    let queue = queueFor(source);
    await queue.poll();
    await queue.poll();
    let [{ 'Task ID': taskId }] = google.records();
    let readRowEnd = createRowEndCheck(path.join(tmpDir, 'state-inst-a'));
    let endOf = () => readRowEnd({
      sourceId: source.id,
      taskId,
    });
    assert.equal(endOf(), 'unknown', 'the poll that ended the task saw the status before');
    await queue.poll();
    assert.equal(endOf(), 'open');
    for (let [status, expected] of [['Done', 'over'], ['Ready for Review', 'open'], ['Completed', 'over'], ['On hold', 'open']]) {
      google.state.grid[1][2] = status;
      await queue.poll();
      assert.equal(endOf(), expected, status);
    }

    google.state.grid[1][2] = 'Done';
    await queue.poll();
    assert.equal(endOf(), 'over');
    google.state.grid[1][2] = 'New';
    let later = createInstallationClock();
    let laterQueue = () => queueFor(source, {
      now: () => later.now() + 3600000,
      sleep: later.sleep,
    });
    await laterQueue().poll();
    await laterQueue().poll();
    assert.equal(google.records()[0].Status, 'Ready for Review');
    assert.notEqual(endOf(), 'over', 'the end of an earlier round does not count for the next one');
  });

  it('still shows acceptance when the row was moved to another position on the same tab', async () => {
    let { google, source } = setup([HEADER, newRow()]);
    let queue = queueFor(source);
    await queue.poll();
    await queue.poll();
    let row = google.state.grid[1];
    google.state.grid = [HEADER, taskRow({ 'Task ID': 'T-OTHER', 'Agent ID': 'worker-2', 'Status': 'New' }), row];
    row[2] = 'Done';
    await queueFor(source).poll();
    let shown = google.state.grid.find(item => item[0] === row[0]);
    assert.equal(shown?.[11], 'Done', 'acceptance reaches the row by its Task ID after the move');
  });

  it('records the review stage for a finished row that was archived before the owner accepted it', async () => {
    let { google, source } = setup([HEADER, newRow()]);
    let queue = queueFor(source);
    await queue.poll();
    await queue.poll();
    let row = google.state.grid[1];
    google.state.grid = [HEADER];
    google.state.history = [HEADER, row];
    await queueFor(source).poll();
    let journalFile = fs.readdirSync(path.join(tmpDir, 'state-inst-a')).find(name => name.endsWith('.json') && !name.includes('row-memory'));
    let journal = JSON.parse(fs.readFileSync(path.join(tmpDir, 'state-inst-a', journalFile), 'utf8'));
    let [entry] = Object.values(journal.tasks);
    assert.equal(entry.state, 'done');
    assert.equal(entry.shown.stage, 'Waiting for owner review', 'the archive keeps the review stage, not Done');
  });

  it('keeps stored serials identical when the sheet time zone changes before the next run', async () => {
    let { google, source } = setup([HEADER, newRow()]);
    let queue = queueFor(source);
    await queue.poll();
    await queue.poll();
    google.state.grid[1][2] = 'Done';
    await queueFor(source).poll();
    let stored = google.state.grid[1][8];
    let moved = createFakeGoogle({
      spreadsheetId: SPREADSHEET_ID,
      sheet: SHEET,
      grid: google.state.grid,
      formats: FORMATS,
      timeZone: 'Asia/Kolkata',
    });
    let secrets = createMemorySecrets();
    let workspace = createWorkspaceService({
      dir: path.join(tmpDir, 'google-workspace-2'),
      fetch: moved.fetch,
      secrets,
    });
    signInFake(workspace.account, secrets, moved);
    let services = createServiceRegistry();
    services.provide('googleWorkspace', workspace);
    let restarted = createTaskSource({
      type: 'google-sheets',
      spreadsheetId: SPREADSHEET_ID,
      sheet: SHEET,
      access: 'rest',
    }, {
      services,
    });
    await queueFor(restarted).poll();
    assert.equal(moved.state.grid[1][8], stored, 'the stored finish serial is not rewritten');
  });

  describe('with the claim and the notification in one column', () => {
    const SHARED = {
      ...FIELDS,
      notification: 'Claim',
    };
    const STATUS_EVENTS = {
      done: ['done', 'completed'],
      cancel: ['cancelled'],
    };

    function sharedQueue(source, overrides = {}) {
      return queueFor(source, {
        fields: SHARED,
        statusEvents: STATUS_EVENTS,
        ...overrides,
      });
    }

    function disagreementOf(row) {
      let rules = stateRulesOf({
        fields: SHARED,
        donePatch: {
          Status: 'Ready for Review',
        },
        claimedPatch: {
          Status: 'In progress',
        },
        statusEvents: STATUS_EVENTS,
        notifications: {
          review: REVIEW_TEXT,
        },
      });
      return stateDisagreement({
        status: row.Status,
        stage: row.Stage,
        message: row.Claim,
      }, rules);
    }

    it('replaces the review text in the shared cell with the Done text, and the row stays consistent', async () => {
      let { google, source } = setup([HEADER, newRow()]);
      let queue = sharedQueue(source);
      await queue.poll();
      await queue.poll();
      assert.equal(google.records()[0].Claim, REVIEW_TEXT);
      let finished = google.state.grid[1][8];
      google.state.grid[1][2] = 'Done';
      await queue.poll();
      let [row] = google.records();
      assert.equal(row.Stage, 'Done');
      assert.match(row.Claim, /^Done by /);
      assert.equal(google.state.grid[1][8], finished, 'the finish date is not rewritten');
      assert.equal(disagreementOf(row), null, 'the app does not report its own row');
      let writes = google.state.writes.length;
      await queue.poll();
      assert.equal(google.state.writes.length, writes, 'a further poll writes nothing');
    });

    it('replaces the review text in the shared cell with the cancel text', async () => {
      let { google, source } = setup([HEADER, newRow()]);
      let queue = sharedQueue(source);
      await queue.poll();
      await queue.poll();
      google.state.grid[1][2] = 'Cancelled';
      await queue.poll();
      let [row] = google.records();
      assert.equal(row.Stage, 'Cancelled');
      assert.equal(row.Claim, 'Cancelled by the owner.');
      assert.equal(disagreementOf(row), null);
    });

    it('does not overwrite a live claim that takes the shared cell', async () => {
      let { google, source } = setup([HEADER, newRow()]);
      let queue = sharedQueue(source);
      await queue.poll();
      await queue.poll();
      let liveClaim = 'worker-2@inst-b #tok-live until 2999-01-01T00:00:00.000Z';
      google.state.grid[1][5] = liveClaim;
      google.state.grid[1][2] = 'Done';
      await queue.poll();
      let [row] = google.records();
      assert.equal(row.Claim, liveClaim, 'the claim is not replaced');
      assert.doesNotMatch(row.Claim, /^Done by /, 'no acceptance text is written over a held claim');
    });

    it('keeps the owner\'s own text in the shared cell', async () => {
      let { google, source } = setup([HEADER, newRow()]);
      let queue = sharedQueue(source);
      await queue.poll();
      await queue.poll();
      google.state.grid[1][5] = 'Owner note: ship on Monday';
      google.state.grid[1][2] = 'Done';
      await queue.poll();
      let [row] = google.records();
      assert.equal(row.Claim, 'Owner note: ship on Monday');
      assert.equal(row.Stage, 'Done');
    });
  });
});
