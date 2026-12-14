import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWorkspaceService } from '../../src/node/google-workspace/workspace-service.js';
import { createServiceRegistry } from '../../src/node/plugins/plugin-services.js';
import { columnLetter, rangeStart } from '../../src/node/tracker-queue/google-sheets-source.js';
import { createTaskSource } from '../../src/node/tracker-queue/task-sources.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { createFakeGoogle, createInstallationClock, createMemorySecrets, signInFake } from './fixtures/fake-google-sheets.js';

const SPREADSHEET_ID = 'test-spreadsheet';
const SHEET = 'Agent tasks';
const HEADER = [
  'Task ID',
  'Agent ID',
  'Status',
  'Task',
  'Details',
  'Claim',
  'Session',
  'Started',
  'Finished',
  'Notification',
  'Output',
];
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
};

function taskRow(values) {
  return HEADER.map(name => values[name] ?? '');
}

for (let access of [
  'rest',
  'mcp',
]) describe(`google sheets tracker source over ${access}`, () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-google-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  function setup(grid, options = {}) {
    let google = createFakeGoogle({
      spreadsheetId: SPREADSHEET_ID,
      sheet: SHEET,
      grid,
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
      access,
      ...options,
    }, {
      services,
    });
    return {
      google,
      workspace,
      source,
    };
  }

  function queueFor(source, overrides = {}) {
    let installationId = overrides.installationId ?? 'inst-a';
    return createTrackerQueue({
      source,
      dispatcher: overrides.dispatcher,
      workerId: 'worker-1',
      installationId,
      stateDir: path.join(tmpDir, `state-${installationId}`),
      fields: FIELDS,
      settleMs: 60,
      maxWriteLagMs: 30,
      ...createInstallationClock(),
      ...overrides,
    });
  }

  function dispatcher(report = 'running') {
    let starts = [];
    return {
      starts,
      report,
      async start(task) {
        starts.push(task);
        return {
          sessionId: `session-${task.taskId}`,
        };
      },
      async status() {
        return this.report;
      },
    };
  }

  it('maps header names to fields and sheet rows to row keys', async () => {
    let { source } = setup([
      [
        'Agent tasks',
      ],
      [
        'Task ID',
        'Agent ID',
        '',
        'Task',
      ],
      [
        'T-1',
        'worker-1',
        'ignored',
        'First',
      ],
      [],
      [
        '',
        'worker-2',
        '',
        'Second',
      ],
    ], {
      headerRow: 2,
    });

    let rows = await source.listRows();

    assert.deepEqual(rows, [
      {
        rowKey: '3',
        fields: {
          'Task ID': 'T-1',
          'Agent ID': 'worker-1',
          'Task': 'First',
        },
      },
      {
        rowKey: '5',
        fields: {
          'Task ID': '',
          'Agent ID': 'worker-2',
          'Task': 'Second',
        },
      },
    ]);
    assert.equal(columnLetter(28), 'AB');
    assert.deepEqual(rangeStart('\'It\'\'s\'!C4:F9'), {
      row: 4,
      column: 3,
    });
  });

  it('claims a row, writes the minted task id back and records the result', async () => {
    let { google, source } = setup([
      HEADER,
      taskRow({
        'Agent ID': 'worker-1',
        'Status': 'New',
        'Task': 'Rotate the logs',
        'Details': 'Keep a week.',
      }),
    ]);
    let runs = dispatcher();
    let queue = queueFor(source, {
      dispatcher: runs,
      claimedPatch: {
        Status: 'In progress',
      },
      donePatch: {
        Status: 'Done',
      },
    });

    let first = await queue.poll();

    assert.equal(first.claimed.length, 1);
    let taskId = first.claimed[0].taskId;
    assert.match(taskId, /^task-[0-9a-f]{12}$/);
    assert.equal(runs.starts[0].claimedStatus, 'New');
    let [row] = google.records();
    assert.equal(row['Task ID'], taskId);
    assert.equal(row.Status, 'In progress');
    assert.equal(row.Session, `session-${taskId}`);
    assert.match(row.Claim, /^worker-1@inst-a #[0-9a-f]+ until /);
    assert.ok(!Number.isNaN(Date.parse(row.Started)));
    assert.ok(google.state.writes.length > 0);
    assert.ok(google.state.writes.every(write => write.access === access && write.literal));

    runs.report = {
      state: 'done',
      output: 'Board default, card tracker-x (Done)',
    };
    let second = await queue.poll();

    assert.deepEqual(second.finished, [
      {
        taskId,
        state: 'done',
      },
    ]);
    [row] = google.records();
    assert.equal(row.Status, 'Done');
    assert.equal(row.Claim, '');
    assert.equal(row.Output, 'Board default, card tracker-x (Done)');
    assert.equal(row.Notification, `Done by worker-1@inst-a: session-${taskId}`);
    assert.ok(!Number.isNaN(Date.parse(row.Finished)));
  });

  it('runs on a sheet without claim and session columns, keeping the claim in the notification column', async () => {
    let header = [
      'Agent ID',
      'Published',
      'Start',
      'Finish',
      'Status',
      'Description',
      'Name',
      'Project',
      'Repo',
      'Git commit',
      'Task ID',
      'Related',
      'Notification',
      'Input Context',
      'Output Context',
      'Priority',
    ];
    let { google, source } = setup([
      header,
      [
        'worker-1',
        '2026-12-11',
        '',
        '',
        'new',
        'Reply with OK.',
        'No-op check',
        'portal',
        '',
        '',
        'E2E-1',
        '',
        '',
        'Approved by the owner.',
        '',
        'Low',
      ],
    ]);
    let runs = dispatcher();
    let queue = queueFor(source, {
      dispatcher: runs,
      fields: {
        id: 'Task ID',
        assignee: 'Agent ID',
        status: 'Status',
        title: 'Name',
        description: 'Description',
        claim: 'Notification',
        session: 'Output Context',
        startedAt: 'Start',
        finishedAt: 'Finish',
        notification: 'Notification',
        output: 'Output Context',
      },
      eligibleStatuses: [
        'New',
      ],
      claimedPatch: {
        Status: 'In progress',
      },
      donePatch: {
        Status: 'Done',
      },
    });

    await queue.poll();

    let [row] = google.records();
    assert.equal(row.Status, 'In progress');
    assert.match(row.Notification, /^worker-1@inst-a #[0-9a-f]+ until /);
    assert.equal(row['Output Context'], 'session-E2E-1');
    assert.equal(row['Input Context'], 'Approved by the owner.');

    runs.report = {
      state: 'done',
      output: 'Board default, card tracker-e2e-1 (Done)',
    };
    await queue.poll();

    [row] = google.records();
    assert.equal(row.Status, 'Done');
    assert.equal(row.Notification, 'Done by worker-1@inst-a: session-E2E-1');
    assert.equal(row['Output Context'], 'Board default, card tracker-e2e-1 (Done)');
    assert.equal((await queue.poll()).claimed.length, 0);
  });

  it('writes the failure message to the notification field', async () => {
    let { google, source } = setup([
      HEADER,
      taskRow({
        'Task ID': 'T-9',
        'Agent ID': 'worker-1',
        'Task': 'Break',
      }),
    ]);
    let runs = dispatcher();
    let queue = queueFor(source, {
      dispatcher: runs,
      dateFormat: 'date',
    });
    await queue.poll();
    runs.report = 'unknown';

    await queue.poll();

    let [row] = google.records();
    assert.equal(row.Notification, 'Failed: session_missing');
    assert.match(row.Finished, /^\d{4}-\d{2}-\d{2}$/);
  });

  it('releases the claim and reports the failure when the run cannot start', async () => {
    let { google, source } = setup([
      HEADER,
      taskRow({
        'Agent ID': 'worker-1',
        'Task': 'Unstartable',
      }),
    ]);
    let queue = queueFor(source, {
      dispatcher: {
        async start() {
          throw new Error('board refused');
        },
        async status() {
          return 'unknown';
        },
      },
    });

    let result = await queue.poll();

    assert.equal(result.finished[0].state, 'failed');
    let [row] = google.records();
    assert.equal(row.Claim, '');
    assert.equal(row.Notification, 'Failed: dispatch_failed: board refused');
    assert.match(row['Task ID'], /^task-/);
  });

  it('lets only one of two installations win a race for the same row', async () => {
    let { google, source } = setup([
      HEADER,
      taskRow({
        'Task ID': 'T-1',
        'Agent ID': 'worker-1',
        'Task': 'Contended',
      }),
    ]);
    let runsA = dispatcher();
    let runsB = dispatcher();
    let queueA = queueFor(source, {
      dispatcher: runsA,
      installationId: 'inst-a',
    });
    let queueB = queueFor(source, {
      dispatcher: runsB,
      installationId: 'inst-b',
    });

    let [resultA, resultB] = await Promise.all([
      queueA.poll(),
      queueB.poll(),
    ]);

    assert.equal(resultA.claimed.length + resultB.claimed.length, 1);
    assert.equal(runsA.starts.length + runsB.starts.length, 1);
    let loser = resultA.claimed.length ? resultB : resultA;
    assert.deepEqual(loser.skipped.map(item => item.reason), [
      'claim_lost',
    ]);
    let winner = resultA.claimed.length ? 'inst-a' : 'inst-b';
    assert.match(google.records()[0].Claim, new RegExp(`^worker-1@${winner} #`));
  });

  it('takes one row of a duplicated task id and leaves the copy untouched', async () => {
    let { google, source } = setup([
      HEADER,
      taskRow({
        'Task ID': 'T-1',
        'Agent ID': 'worker-1',
        'Task': 'Original',
      }),
      taskRow({
        'Task ID': 'T-1',
        'Agent ID': 'worker-1',
        'Task': 'Copy',
      }),
    ]);
    let queue = queueFor(source, {
      dispatcher: dispatcher(),
    });

    let result = await queue.poll();

    assert.deepEqual(result.claimed.map(item => item.rowKey), [
      '2',
    ]);
    assert.deepEqual(result.skipped, [
      {
        taskId: 'T-1',
        rowKey: '3',
        reason: 'duplicate',
        duplicateOf: '2',
      },
    ]);
    assert.equal(google.records()[1].Claim, '');
    assert.equal(google.records()[1].Session, '');
  });

  it('refuses a write when the row moved since it was read', async () => {
    let { google, source } = setup([
      HEADER,
      taskRow({
        'Task ID': 'T-1',
        'Agent ID': 'worker-1',
        'Task': 'Moving',
      }),
    ]);
    await source.listRows();
    google.state.grid.splice(1, 0, taskRow({
      'Task ID': 'T-0',
      'Task': 'Inserted above',
    }));

    await assert.rejects(source.updateRow('2', {
      Session: 's-1',
    }, {
      'Task ID': 'T-1',
    }), {
      code: 'row_changed',
    });

    assert.equal(google.state.writes.length, 0);
    assert.equal(google.records()[0].Session, '');
  });

  it('claims nothing while a field it writes has no column', async () => {
    let header = HEADER.filter(name => name !== 'Session');
    let { google, source } = setup([
      header,
      header.map(name => ({
        'Task ID': 'T-1',
        'Agent ID': 'worker-1',
        'Task': 'No session column',
      })[name] ?? ''),
    ]);
    let alerts = [];
    let queue = queueFor(source, {
      dispatcher: dispatcher(),
      onAlert: alert => alerts.push(alert),
    });

    let result = await queue.poll();

    assert.equal(result.claimed.length, 0);
    assert.equal(result.skipped[0].reason, 'missing_fields');
    assert.match(alerts[0].message, /Session/);
    assert.equal(google.state.writes.length, 0);
  });
});
