import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createGoogleSheetsTaskSource } from '../../src/node/tracker-queue/google-sheets-source.js';
import { createRestSheetsTransport } from '../../src/node/tracker-queue/google-sheets-transports.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { createFakeGoogle } from './fixtures/fake-google-sheets.js';
import { trackerBudget } from './fixtures/tracker-host.js';

const HEADER = [
  'Task #', 'Agent ID', 'Progress %', 'Progress', 'Current status', 'Priority', 'Activity',
  'Duration', 'Project name', 'Current Stage', 'Published date', 'Start date', 'Last Update',
  'Finish date', 'Task description', 'Github repo', 'Task name', 'Git commit ID', 'Task ID',
  'Related tasks', 'Notification message', 'Input Context', 'Output Context', 'Resource Group',
];
const TASK = {
  'Task #': '7',
  'Agent ID': 'portal',
  'Task name': 'Check Portal progress',
  'Task ID': 'portal-progress',
  'Current status': 'New',
  'Resource Group': 'balanced',
};
const FOREIGN_CLAIM = 'other@host #abc until 2099-12-31T12:00:00.000Z';

function board(t, { refuseResult = 0 } = {}) {
  let stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-ownership-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let config = { spreadsheetId: 'board', sheet: 'Sheet1' };
  let google = createFakeGoogle({
    ...config,
    grid: [HEADER, HEADER.map(name => TASK[name] ?? '')],
  });
  google.state.accessTokens.add('fixture');
  let transport = createRestSheetsTransport({
    spreadsheetId: config.spreadsheetId,
    getAccessToken: async () => 'fixture',
    fetch: async (url, init) => {
      if (refuseResult && init.method === 'POST' && init.body.includes('Ready for Review')) {
        return new Response('{}', { status: refuseResult });
      }
      return google.fetch(url, init);
    },
  });
  let source = createGoogleSheetsTaskSource(config, { transport });
  let starts = [];
  let controls = {
    allowResult() {
      refuseResult = 0;
    },
    settle() {},
    report: () => ({ state: 'done', output: 'Complete' }),
  };
  let queue = createTrackerQueue({
    source,
    stateDir,
    workerId: 'portal',
    installationId: 'desktop',
    dispatcher: {
      async start(task) {
        starts.push(task);
        return { sessionId: 'card' };
      },
      status: async () => controls.report(),
      applyEvent: async () => ({}),
    },
    fields: {
      id: 'Task ID', assignee: 'Agent ID', status: 'Current status', title: 'Task name',
      description: 'Task description', claim: 'Notification message', session: 'Output Context',
      notification: 'Notification message', output: 'Output Context', progress: 'Progress %',
      stage: 'Current Stage', lastUpdate: 'Last Update',
    },
    contextFields: ['Input Context'],
    eligibleStatuses: ['New'],
    claimedPatch: { 'Current status': 'In progress' },
    failedPatch: { 'Current status': 'Failed' },
    donePatch: { 'Current status': 'Ready for Review' },
    readBudget: trackerBudget,
    now: () => Date.UTC(2026, 11, 10),
    sleep: async () => controls.settle(),
  });
  let { grid, writes } = google.state;
  let edit = (field, value) => {
    grid[1][grid[0].indexOf(field)] = value;
  };
  return { queue, starts, controls, grid, writes, edit, row: () => google.records()[0] };
}

for (let [status, code] of [[401, 'google_auth_required'], [429, 'quota_exceeded']]) {
  test(`retries a rejected result after HTTP ${status} without dispatching again`, async t => {
    let { queue, starts, controls, row, writes } = board(t, { refuseResult: status });
    await queue.poll();
    let before = writes.length;
    await assert.rejects(queue.poll(), { code });
    assert.equal(writes.length, before);
    assert.equal(row()['Current status'], 'In progress');
    controls.allowResult();
    await queue.poll();
    await queue.poll();
    assert.equal(starts.length, 1);
    assert.equal(writes.length, before + 1);
    assert.equal(row()['Current status'], 'Ready for Review');
    assert.equal(row()['Output Context'], 'Complete');
  });
}

test('checks eligibility again after the timed claim before writing progress or starting', async t => {
  let { queue, starts, controls, edit, row } = board(t);
  controls.settle = () => edit('Current status', 'Paused');
  await queue.poll();
  assert.equal(starts.length, 0);
  assert.equal(row()['Current status'], 'Paused');
  assert.equal(row()['Notification message'], '');
  assert.equal(row()['Current Stage'], '');
});

test('keeps a sorted claim with its task and reads the latest input by header', async t => {
  let { queue, starts, controls, edit, grid } = board(t);
  controls.settle = () => {
    edit('Input Context', 'Include stage');
    for (let cells of grid) cells.reverse();
    grid.splice(1, 0, grid[0].map(name => name === 'Task ID' ? 'other' : ''));
  };
  let result = await queue.poll();
  assert.equal(result.claimed[0].rowKey, '3');
  assert.equal(starts[0].fields['Input Context'], 'Include stage');
  await queue.poll();
  assert.equal(grid[2][grid[0].indexOf('Output Context')], 'Complete');
  assert.equal(grid[1][grid[0].indexOf('Output Context')], '');
});

for (let [field, value] of [
  ['Task #', '8'],
  ['Current status', 'Paused'],
  ['Resource Group', 'economy'],
  ['Input Context', 'New scope'],
  ['Agent ID', 'another'],
  ['Notification message', FOREIGN_CLAIM],
  ['Git commit ID', 'abc123'],
]) {
  test(`defers a completion racing with a change to ${field}`, async t => {
    let { queue, controls, edit, writes, row } = board(t);
    await queue.poll();
    let before = writes.length;
    controls.report = () => {
      edit(field, value);
      return { state: 'done', output: 'Stale' };
    };
    let result = await queue.poll();
    assert.equal(writes.length, before);
    assert.equal(row()[field], value);
    assert.equal(result.finished.length, 0);
    assert.equal(result.skipped[0].reason, 'row_changed');
  });
}

test('defers stale progress but ignores recalculated columns on retry', async t => {
  let { queue, controls, grid, edit, writes, row } = board(t);
  await queue.poll();
  let before = writes.length;
  controls.report = () => {
    edit('Current status', 'Paused');
    return { state: 'running', progress: 75, stage: 'Review' };
  };
  await queue.poll();
  assert.equal(writes.length, before);
  edit('Current status', 'In progress');
  controls.report = () => {
    edit('Duration', '32 minutes');
    return { state: 'running', progress: 75, stage: 'Review' };
  };
  await queue.poll();
  await queue.poll();
  assert.equal(writes.length, before + 1);
  assert.equal(grid[1][grid[0].indexOf('Progress %')], 0.75);
  assert.equal(row()['Current Stage'], 'Review');
  assert.equal(row()['Duration'], '32 minutes');
});

test('an amendment cannot change a task after losing its claim', async t => {
  let { queue, edit, row } = board(t);
  await queue.poll();
  edit('Notification message', FOREIGN_CLAIM);
  let result = await queue.amendInput({ taskId: TASK['Task ID'], patch: { body: 'Late change' } });
  assert.equal(result.ok, false);
  assert.equal(row()['Task description'], '');
});

test('restores a cleared claim before delivering the result of the same session', async t => {
  let { queue, starts, edit, row } = board(t);
  await queue.poll();
  edit('Notification message', '');
  assert.equal((await queue.poll()).finished.length, 0);
  assert.match(row()['Notification message'], /^portal@desktop #/);
  assert.equal((await queue.poll()).finished.length, 1);
  assert.equal(row()['Output Context'], 'Complete');
  assert.equal(starts.length, 1);
});

test('a replacement session cannot receive a result from a cleared claim', async t => {
  let { queue, edit, row, writes } = board(t);
  await queue.poll();
  let before = writes.length;
  edit('Notification message', '');
  edit('Output Context', 'another session');
  assert.equal((await queue.poll()).finished.length, 0);
  assert.equal(writes.length, before);
  assert.equal(row()['Output Context'], 'another session');
});

test('a corrected delivery writes the full answer and commit exactly once', async t => {
  let { queue, controls, row, writes } = board(t);
  controls.report = () => ({ state: 'failed' });
  await queue.poll();
  await queue.poll();
  let input = { taskId: TASK['Task ID'], sessionId: 'card', output: 'Full answer', commitId: 'a123456' };
  let before = writes.length;
  assert.equal((await queue.redeliver(input)).ok, true);
  assert.equal((await queue.redeliver(input)).idempotent, true);
  assert.equal(writes.length, before + 1);
  assert.equal(row()['Git commit ID'], input.commitId);
  // The review line now precedes the commit note: the end status Ready for Review waits for the owner.
  assert.equal(row()['Notification message'], 'Work finished; waits for the owner\'s review.\nCommit: ' + input.commitId);
  assert.equal(row()['Output Context'], input.output);
  assert.equal(row()['Current status'], 'Ready for Review');
});

test('does not replace a newer claim with the corrected result of an old failure', async t => {
  let { queue, controls, edit, row } = board(t);
  controls.report = () => ({ state: 'failed' });
  await queue.poll();
  await queue.poll();
  edit('Notification message', FOREIGN_CLAIM);
  let result = await queue.redeliver({ taskId: TASK['Task ID'], sessionId: 'card' });
  assert.equal(result.ok, false);
  assert.equal(row()['Notification message'], FOREIGN_CLAIM);
  assert.equal(row()['Current status'], 'Failed');
});

test('an edited input fences a failed result while the revision settles', async t => {
  let { queue, controls, edit, row } = board(t);
  await queue.poll();
  edit('Input Context', 'New requirement');
  controls.report = () => ({ state: 'failed', revision: 1 });
  let result = await queue.poll();
  assert.equal(result.finished.length, 0);
  assert.equal(row()['Current status'], 'In progress');
});
