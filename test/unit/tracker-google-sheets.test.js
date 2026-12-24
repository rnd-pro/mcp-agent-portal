import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWorkspaceService } from '../../src/node/google-workspace/workspace-service.js';
import { createServiceRegistry } from '../../src/node/plugins/plugin-services.js';
import { columnLetter, createGoogleSheetsTaskSource, rangeStart } from '../../src/node/tracker-queue/google-sheets-source.js';
import { createRestSheetsTransport, isRefused } from '../../src/node/tracker-queue/google-sheets-transports.js';
import { readDisplacedWrites } from '../../src/node/tracker-queue/displaced-writes.js';
import { sheetCellValue } from '../../src/node/tracker-queue/google-sheets-values.js';
import { createTaskSource } from '../../src/node/tracker-queue/task-sources.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { trackerBudget } from './fixtures/tracker-host.js';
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

function taskRow(values, header = HEADER) {
  return header.map(name => values[name] ?? '');
}

const FORMATS = {
  'Started': 'datetime',
  'Finished': 'datetime',
  'Start': 'datetime',
  'Finish': 'datetime',
  'Progress': 'percent',
  'Last Update': 'datetime',
};

const RUN_HEADER = [
  ...HEADER,
  'Progress',
  'Stage',
  'Last Update',
];
const RUN_FIELDS = {
  ...FIELDS,
  progress: 'Progress',
  stage: 'Stage',
  lastUpdate: 'Last Update',
};
// 20:30 UTC is 02:00 of the next day in the sheet's zone.
const SHEET_TIME_ZONE = 'Asia/Kolkata';
const CLOCK_START = Date.UTC(2026, 11, 16, 20, 30);

// The date serial of a wall time: days since 1899-12-30.
function serial(...wall) {
  return (Date.UTC(...wall) - Date.UTC(1899, 11, 30)) / 86_400_000;
}

function fixedClock() {
  let clock = CLOCK_START;
  return {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    advance(ms) {
      clock += ms;
    },
  };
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

  function setup(grid, options = {}, spreadsheet = {}) {
    let google = createFakeGoogle({
      spreadsheetId: SPREADSHEET_ID,
      sheet: SHEET,
      grid,
      formats: FORMATS,
      ...spreadsheet,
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
      readBudget: trackerBudget,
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

  function setupRun(cells = {}) {
    return setup([
      RUN_HEADER,
      taskRow({
        'Task ID': 'T-1',
        'Agent ID': 'worker-1',
        'Status': 'New',
        'Task': 'Measure',
        ...cells,
      }, RUN_HEADER),
    ], {}, {
      timeZone: SHEET_TIME_ZONE,
    });
  }

  function rawCell(google, name) {
    return google.cell(2, RUN_HEADER.indexOf(name) + 1);
  }

  it('writes progress as a fraction and times as date serials in the sheet time zone', async () => {
    let { google, source } = setupRun();
    let runs = dispatcher({
      state: 'running',
      progress: 95,
      stage: '=1+1',
    });
    let clock = fixedClock();
    let queue = queueFor(source, {
      dispatcher: runs,
      fields: RUN_FIELDS,
      ...clock,
    });

    await queue.poll();

    assert.equal(rawCell(google, 'Progress'), 0);
    assert.ok(Math.abs(rawCell(google, 'Started') - serial(2026, 11, 17, 2, 0)) < 1 / 86_400);
    assert.equal(rawCell(google, 'Last Update'), rawCell(google, 'Started'));

    clock.advance(90 * 60_000);
    await queue.poll();

    assert.equal(rawCell(google, 'Progress'), 0.95);
    assert.ok(Math.abs(rawCell(google, 'Last Update') - serial(2026, 11, 17, 3, 30)) < 1 / 86_400);
    assert.equal(rawCell(google, 'Stage'), '=1+1');

    runs.report = {
      state: 'done',
      output: '=HYPERLINK("https://example.test")',
    };
    await queue.poll();

    assert.equal(rawCell(google, 'Progress'), 1);
    assert.equal(typeof rawCell(google, 'Finished'), 'number');
    assert.equal(rawCell(google, 'Output'), '=HYPERLINK("https://example.test")');
    assert.ok(google.state.writes.every(write => write.access === access && write.literal));
    let numeric = new Set(google.state.writes.flatMap(write => write.cells)
      .filter(cell => typeof cell.value === 'number')
      .map(cell => RUN_HEADER[cell.column - 1]));
    assert.deepEqual([...numeric].sort(), [
      'Finished',
      'Last Update',
      'Progress',
      'Started',
    ]);
  });

  it('treats its own native values as no change across polls and restarts', async () => {
    let { google, source } = setupRun();
    let events = [];
    let runs = {
      ...dispatcher({
        state: 'running',
        progress: 40,
        stage: 'Execute',
      }),
      async applyEvent(sessionId, task, event) {
        events.push(event.kind);
        return {};
      },
    };
    let options = {
      dispatcher: runs,
      fields: RUN_FIELDS,
      coalesceMs: 0,
      ...fixedClock(),
    };
    let queue = queueFor(source, options);
    await queue.poll();
    await queue.poll();
    let writes = google.state.writes.length;

    let again = await queue.poll();
    let restarted = await queueFor(source, options).poll();

    assert.equal(rawCell(google, 'Progress'), 0.4);
    assert.equal(google.state.writes.length, writes);
    assert.deepEqual([...again.events, ...restarted.events], []);
    assert.deepEqual(restarted.claimed, []);
    assert.deepEqual(events, []);
  });

  it('writes native values when a failed task is redelivered, and a date without a time of day', async () => {
    let { google, source } = setupRun();
    let runs = dispatcher({
      state: 'failed',
      reason: 'audit',
    });
    let queue = queueFor(source, {
      dispatcher: runs,
      fields: RUN_FIELDS,
      dateFormat: 'date',
      ...fixedClock(),
    });
    await queue.poll();
    await queue.poll();

    let result = await queue.redeliver({
      taskId: 'T-1',
      sessionId: 'session-T-1',
    });

    assert.deepEqual(result, {
      ok: true,
      idempotent: false,
    });
    assert.equal(rawCell(google, 'Progress'), 1);
    for (let name of [
      'Started',
      'Finished',
      'Last Update',
    ]) assert.equal(rawCell(google, name), serial(2026, 11, 17), name);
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
    ], {}, {
      formats: {
        Finished: 'date',
      },
    });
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

  const NUMBERED_HEADER = [
    'Task #',
    ...HEADER,
  ];

  function historyRow(values) {
    return taskRow({
      'Agent ID': 'worker-1',
      'Status': 'Done',
      'Task': 'Finished earlier',
      ...values,
    }, NUMBERED_HEADER);
  }

  function newRow(values) {
    return historyRow({
      'Status': 'New',
      'Task': 'Asked now',
      ...values,
    });
  }

  it('takes no row whose task id or number is on the history tab, in one read per idle poll', async () => {
    let { google, source } = setup([
      NUMBERED_HEADER,
      newRow({
        'Task ID': 'T-1',
      }),
      newRow({
        'Task ID': 'T-7',
        'Task #': '#12',
      }),
      newRow({
        'Task ID': 'T-8',
        'Task #': '13',
      }),
    ], {}, {
      history: [
        NUMBERED_HEADER,
        historyRow({
          'Task ID': 'T-1',
          'Task #': '11',
        }),
        historyRow({
          'Task ID': 'T-2',
          'Task #': '12',
        }),
      ],
    });
    let alerts = [];
    let runs = dispatcher();
    let queue = queueFor(source, {
      dispatcher: runs,
      onAlert: alert => alerts.push(alert),
    });

    let result = await queue.poll();

    assert.deepEqual(runs.starts.map(task => task.taskId), [
      'T-8',
    ]);
    assert.deepEqual(result.skipped, [
      {
        taskId: 'T-1',
        rowKey: '2',
        reason: 'duplicate',
        duplicateOf: 'history:2',
      },
      {
        taskId: 'T-7',
        rowKey: '3',
        reason: 'duplicate',
        duplicateOf: 'history:3',
      },
    ]);
    assert.deepEqual(alerts.map(alert => [alert.reason, alert.taskId]), [
      ['history_conflict', 'T-1'],
      ['history_conflict', 'T-7'],
    ]);
    assert.match(alerts[1].message, /as T-2/);
    assert.equal(google.records()[0].Claim, '');

    google.state.requests.length = 0;
    google.state.mcpCalls.length = 0;
    await queue.poll();

    if (access === 'rest') assert.deepEqual(google.state.requests.map(request => request.split('/').at(-1)), ['values:batchGet']);
    else assert.deepEqual(google.state.mcpCalls, ['get_values', 'get_values']);
  });

  it('reopens a finished task on its card once its row is back from the history tab', async () => {
    let { google, source } = setup([
      HEADER,
      taskRow({
        'Task ID': 'T-1',
        'Agent ID': 'worker-1',
        'Status': 'New',
        'Task': 'Reopened later',
      }),
    ], {}, {
      history: [
        HEADER,
      ],
    });
    let runs = dispatcher();
    let queue = queueFor(source, {
      dispatcher: runs,
      eligibleStatuses: ['New'],
      claimedPatch: {
        Status: 'In progress',
      },
      donePatch: {
        Status: 'Done',
      },
    });
    await queue.poll();
    runs.report = 'done';
    await queue.poll();
    google.state.history.push(...google.state.grid.splice(1, 1));

    assert.deepEqual((await queue.poll()).claimed, []);

    google.state.grid.push(...google.state.history.splice(1, 1));
    assert.deepEqual((await queue.poll()).claimed, []);
    google.state.grid[1][HEADER.indexOf('Status')] = 'New';
    runs.report = 'running';
    let reopened = await queue.poll();

    assert.deepEqual(reopened.claimed, [
      {
        taskId: 'T-1',
        rowKey: '2',
        sessionId: 'session-T-1',
      },
    ]);
    assert.equal(runs.starts[1].cardId, 'session-T-1');
    assert.equal(runs.starts[1].revision, 2);
  });

  function setupHistory(history, options = {}) {
    let context = setup([
      NUMBERED_HEADER,
      newRow({
        'Task ID': 'T-1',
      }),
    ], options, {
      history,
    });
    let alerts = [];
    let queue = queueFor(context.source, {
      dispatcher: dispatcher(),
      eligibleStatuses: ['New'],
      claimedPatch: {
        Status: 'In progress',
      },
      onAlert: alert => alerts.push(alert),
    });
    return {
      ...context,
      alerts,
      queue,
    };
  }

  it('starts nothing once a history tab it has used is gone, until the setting says otherwise', async () => {
    let { google, queue, alerts, workspace } = setupHistory([
      NUMBERED_HEADER,
      historyRow({
        'Task ID': 'T-1',
      }),
    ]);
    assert.equal((await queue.poll()).skipped[0].duplicateOf, 'history:2');
    google.state.history = null;

    for (let poll of [1, 2]) assert.equal((await queue.poll()).skipped[0].reason, 'history_missing', `poll ${poll}`);
    assert.deepEqual(alerts.map(alert => alert.reason), ['history_conflict', 'history_missing']);

    // The name is kept with the queue state, so a new process knows it too.
    let services = createServiceRegistry();
    services.provide('googleWorkspace', workspace);
    let restarted = historySheet => queueFor(createTaskSource({
      type: 'google-sheets',
      spreadsheetId: SPREADSHEET_ID,
      sheet: SHEET,
      access,
      ...(historySheet === undefined ? {} : { historySheet }),
    }, {
      services,
    }), {
      dispatcher: dispatcher(),
    });
    assert.equal((await restarted().poll()).skipped[0].reason, 'history_missing');
    assert.equal((await restarted('').poll()).claimed.length, 1);
  });

  it('starts nothing while a configured history tab is missing', async () => {
    let { queue, alerts } = setupHistory(undefined, {
      historySheet: 'Archive',
    });
    assert.equal((await queue.poll()).skipped[0].reason, 'history_missing');
    assert.match(alerts[0].message, /"Archive"/);
  });

  it('ignores an unrelated tab named History unless it is configured', async () => {
    let notes = [
      ['Date', 'Note'],
      ['1 May', 'T-1'],
    ];
    assert.equal((await setupHistory(notes).queue.poll()).claimed.length, 1);
    fs.rmSync(path.join(tmpDir, 'state-inst-a'), {
      recursive: true,
    });
    let configured = setupHistory(notes, {
      historySheet: 'History',
    });
    assert.equal((await configured.queue.poll()).skipped[0].reason, 'history_unreadable');
  });

  it('raises the alert again when the history tab fails after it was readable in between', async () => {
    let { google, queue, alerts } = setupHistory([
      NUMBERED_HEADER,
      historyRow({
        'Task ID': 'T-1',
      }),
    ]);
    for (let fails of [true, true, false, true]) {
      google.state.historyFails = fails;
      await queue.poll();
    }
    assert.equal(alerts.filter(alert => alert.reason === 'history_unreadable').length, 2);
  });

  it('works without a history tab and sees one that is added later', async () => {
    let { google, source } = setup([
      NUMBERED_HEADER,
      newRow({
        'Task ID': 'T-1',
      }),
    ]);
    let runs = dispatcher();
    let queue = queueFor(source, {
      dispatcher: runs,
    });

    assert.equal((await queue.poll()).claimed.length, 1);
    google.state.history = [
      NUMBERED_HEADER,
      historyRow({
        'Task ID': 'T-2',
      }),
    ];
    google.state.grid.push(newRow({
      'Task ID': 'T-2',
    }));

    assert.equal((await queue.poll()).skipped[0].duplicateOf, 'history:2');
    assert.equal(runs.starts.length, 1);
  });

  it('starts nothing while the history tab cannot be read and still writes results', async () => {
    let { google, source } = setup([
      NUMBERED_HEADER,
      newRow({
        'Task ID': 'T-1',
      }),
    ], {}, {
      history: [
        NUMBERED_HEADER,
      ],
    });
    let alerts = [];
    let runs = dispatcher();
    let queue = queueFor(source, {
      dispatcher: runs,
      donePatch: {
        Status: 'Done',
      },
      onAlert: alert => alerts.push(alert),
    });
    await queue.poll();
    google.state.grid.push(newRow({
      'Task ID': 'T-2',
    }));
    google.state.historyFails = true;
    runs.report = 'done';

    let result = await queue.poll();

    assert.equal(google.records()[0].Status, 'Done');
    assert.equal(result.skipped.find(item => item.taskId === 'T-2').reason, 'history_unreadable');
    assert.equal(runs.starts.length, 1);
    assert.ok(alerts.some(alert => alert.reason === 'history_unreadable'));

    // Readable, but without the column that names the tasks.
    google.state.historyFails = false;
    google.state.history = [
      ['Finished tasks'],
      ['T-2'],
    ];
    assert.equal((await queue.poll()).skipped[0].reason, 'history_unreadable');

    google.state.history = [
      NUMBERED_HEADER,
    ];
    assert.equal((await queue.poll()).claimed[0].taskId, 'T-2');
  });

  it('accepts a result whose row went to the history tab before the poll saw its status', async () => {
    let { google, source } = setup([
      HEADER,
      taskRow({
        'Task ID': 'T-1',
        'Agent ID': 'worker-1',
        'Status': 'New',
        'Task': 'Accepted and moved',
      }),
    ], {}, {
      history: [
        HEADER,
      ],
    });
    let events = [];
    let runs = {
      ...dispatcher(),
      locate: () => ({
        card: {
          sessionId: 'session-T-1',
          closed: events.length > 0,
        },
        problem: null,
      }),
      async applyEvent(sessionId, task, event) {
        events.push([sessionId, event.kind]);
        return {};
      },
    };
    let queue = queueFor(source, {
      dispatcher: runs,
      donePatch: {
        Status: 'Ready for Review',
      },
    });
    await queue.poll();
    runs.report = 'done';
    await queue.poll();
    let [row] = google.state.grid.splice(1, 1);
    row[HEADER.indexOf('Status')] = 'Done';
    google.state.history.push(row);

    await queue.poll();
    await queue.poll();

    assert.deepEqual(events, [
      ['session-T-1', 'completion'],
    ]);
  });

  function setupMoving(rows = []) {
    let context = setup([
      HEADER,
      taskRow({
        'Task ID': 'T-1',
        'Agent ID': 'worker-1',
        'Task': 'Finishing',
      }),
      ...rows,
    ]);
    let alerts = [];
    let runs = dispatcher();
    let queue = queueFor(context.source, {
      dispatcher: runs,
      donePatch: {
        Status: 'Done',
      },
      onAlert: alert => alerts.push(alert),
    });
    return {
      ...context,
      alerts,
      runs,
      queue,
    };
  }

  const FOREIGN_CLAIM = 'worker-2@inst-b #0123456789abcdef until 2099-01-01T00:00:00.000Z';

  // The full messages of displaced writes in the app log.
  function logOf(t) {
    let { mock } = t.mock.method(console, 'error', () => {});
    return () => mock.calls.map(call => String(call.arguments[0])).filter(line => line.includes('write_displaced'));
  }

  // The rows Portal wrote to, by row number.
  let writtenRows = google => google.state.writes.map(write => write.cells[0].row);

  it('reports the row a result hit after rows moved, never writes to it again and writes its own row next', async (t) => {
    let logged = logOf(t);
    let { google, runs, queue, alerts } = setupMoving([
      taskRow({
        'Task ID': 'T-2',
        'Agent ID': 'worker-2',
        'Status': 'In progress',
        'Task': 'Someone else works here',
        'Claim': FOREIGN_CLAIM,
        'Notification': 'Two\nlines',
      }),
    ]);
    await queue.poll();
    runs.report = 'done';
    google.state.writes.length = 0;
    google.state.beforeNextWrite = () => {
      google.state.grid.push(...google.state.grid.splice(1, 1));
    };

    let result = await queue.poll();

    assert.deepEqual(result.finished, []);
    assert.deepEqual(writtenRows(google), [2]);
    assert.match(google.records()[1].Claim, /^worker-1@inst-a /);
    let [alert, ...more] = alerts.filter(item => item.reason === 'write_displaced');
    assert.deepEqual(more, []);
    assert.equal(alert.taskId, 'T-1');
    assert.match(alert.message, /\(Task ID T-2, row 2\)/);
    assert.match(alert.message, /Restore by hand: Claim, Status, Finished, Notification\. .*app log/);
    assert.ok(!alert.message.includes('Two') && !alert.message.includes(FOREIGN_CLAIM), 'no cell text leaves the app log');
    let [line, ...others] = logged();
    assert.deepEqual(others, []);
    assert.ok(line.includes(`Claim: "${FOREIGN_CLAIM}"; Status: "In progress"; Finished: empty; Notification: "Two\\nlines"`), line);
    let [entry] = readDisplacedWrites(path.join(tmpDir, 'state-inst-a'));
    assert.deepEqual({ ...entry, at: 0 }, {
      at: 0,
      taskId: 'T-1',
      rowKey: '2',
      columns: [
        'Claim',
        'Status',
        'Finished',
        'Notification',
      ],
    });

    assert.equal((await queue.poll()).finished.length, 1);
    assert.deepEqual(writtenRows(google), [2, 3]);
    assert.equal(google.records()[1].Status, 'Done');
    assert.equal(google.records()[1].Claim, '');
  });

  it('writes into no further row when rows move again after a displaced write', async () => {
    let { google, runs, queue } = setupMoving(['T-2', 'T-3'].map(id => taskRow({
      'Task ID': id,
      'Agent ID': 'worker-2',
      'Task': 'Someone else works here',
    })));
    await queue.poll();
    runs.report = 'done';
    google.state.writes.length = 0;
    let rotate = () => google.state.grid.push(...google.state.grid.splice(1, 1));
    google.state.beforeNextWrite = () => {
      rotate();
      google.state.beforeNextWrite = rotate;
    };

    await queue.poll();

    assert.equal(google.state.writes.length, 1);
    assert.equal(google.records().find(row => row['Task ID'] === 'T-3').Notification, '');
  });

  it('names the task number of the hit row, and says so when its earlier texts were never read', async (t) => {
    let logged = logOf(t);
    let { google, source } = setup([
      NUMBERED_HEADER,
      newRow({
        'Task ID': 'T-1',
      }),
    ]);
    google.state.beforeNextWrite = () => {
      google.state.grid.splice(1, 0, historyRow({
        'Task #': '#7',
        'Task ID': 'T-7',
        'Agent ID': 'worker-2',
      }));
    };
    let alerts = [];
    let runs = dispatcher();
    let queue = queueFor(source, {
      dispatcher: runs,
      onAlert: alert => alerts.push(alert),
    });

    let result = await queue.poll();

    assert.deepEqual(runs.starts, []);
    assert.equal(result.skipped[0].reason, 'claim_lost');
    assert.match(logged()[0], /\(Task ID T-7, Task # 7, row 2\)\. The earlier texts of Claim are not known/);
    assert.match(alerts[0].message, /\(Task ID T-7, Task # 7, row 2\)\. Restore by hand: Claim\. The earlier texts are not known/);
    assert.equal((await queue.poll()).claimed[0].rowKey, '3');
  });

  // The write and the check are answered, or the check meets Google's rate limit.
  function refuseChecks(google, count, edit) {
    google.state.beforeNextWrite = () => {
      edit?.();
      google.state.refuseReads = count;
    };
  }

  let moveDown = google => google.state.grid.push(...google.state.grid.splice(1, 1));

  it('counts a result as done only once a later read confirms it, without a second write', async () => {
    let { google, runs, queue, alerts } = setupMoving();
    await queue.poll();
    runs.report = 'done';
    google.state.writes.length = 0;
    refuseChecks(google, 1);

    let result = await queue.poll();

    assert.deepEqual(result.finished, []);
    assert.deepEqual(result.skipped.map(item => item.reason), ['write_unconfirmed']);
    assert.deepEqual(alerts.map(alert => alert.reason), ['write_unconfirmed']);

    assert.equal((await queue.poll()).finished.length, 1);
    assert.equal(google.state.writes.length, 1);
  });

  it('reports a displaced result at the next poll when the first or the second check read was refused', async (t) => {
    let logged = logOf(t);
    for (let refuseSecond of [false, true]) {
      let { google, runs, queue, alerts } = setupMoving([
        taskRow({
          'Task ID': 'T-2',
          'Task': 'Beside it',
          'Status': 'Draft',
        }),
      ]);
      await queue.poll();
      runs.report = 'done';
      google.state.writes.length = 0;
      refuseChecks(google, refuseSecond ? 0 : 1, () => moveDown(google));
      if (refuseSecond) {
        google.state.afterNextWrite = () => {
          google.state.refuseSecondRead = true;
        };
      }

      assert.deepEqual((await queue.poll()).finished, []);
      assert.ok(alerts.some(alert => alert.reason === 'write_unconfirmed'));

      assert.equal((await queue.poll()).finished.length, 1);
      let [alert] = alerts.filter(item => item.reason === 'write_displaced');
      assert.match(alert.message, /\(Task ID T-2, row 2\)/);
      assert.match(logged().at(-1), /\(Task ID T-2, row 2\).*Status: "Draft"/);
      assert.deepEqual(writtenRows(google), [2, 3]);
      fs.rmSync(path.join(tmpDir, 'state-inst-a'), {
        recursive: true,
      });
    }
  });

  it('reports a displaced result whose own answer was lost', async (t) => {
    let logged = logOf(t);
    for (let failure of ['after', { status: 503, stored: true }]) {
      let { google, runs, queue, alerts } = setupMoving([
        taskRow({
          'Task ID': 'T-2',
          'Task': 'Beside it',
          'Status': 'Draft',
        }),
      ]);
      await queue.poll();
      runs.report = 'done';
      google.state.writes.length = 0;
      google.state.failNextWrite = failure;
      google.state.beforeNextWrite = () => moveDown(google);

      assert.deepEqual((await queue.poll()).finished, []);
      assert.equal((await queue.poll()).finished.length, 1);

      assert.deepEqual(alerts.map(alert => alert.reason), ['write_unconfirmed', 'write_displaced', 'task_done']);
      assert.match(logged().at(-1), /\(Task ID T-2, row 2\).*Status: "Draft"/);
      assert.deepEqual(writtenRows(google), [2, 3]);
      fs.rmSync(path.join(tmpDir, 'state-inst-a'), {
        recursive: true,
      });
    }
  });

  it('writes a result again that Google never stored, without a report of a hit row', async () => {
    for (let failure of ['before', { status: 503 }]) {
      let { google, runs, queue, alerts } = setupMoving();
      await queue.poll();
      runs.report = 'done';
      google.state.writes.length = 0;
      google.state.failNextWrite = failure;

      assert.deepEqual((await queue.poll()).finished, []);
      assert.equal((await queue.poll()).finished.length, 1);

      assert.deepEqual(alerts.map(alert => alert.reason), ['write_unconfirmed', 'task_done']);
      assert.deepEqual(writtenRows(google), [2]);
      fs.rmSync(path.join(tmpDir, 'state-inst-a'), {
        recursive: true,
      });
    }
  });

  it('does not take a refused write for an unconfirmed one', async () => {
    let { google, runs, queue, alerts } = setupMoving();
    await queue.poll();
    runs.report = 'done';
    google.state.failNextWrite = {
      status: 400,
    };

    await assert.rejects(queue.poll(), /The write failed/);
    assert.deepEqual(alerts, []);
    assert.equal((await queue.poll()).finished.length, 1);
  });

  it('settles an unconfirmed result from the history tab by reading only', async () => {
    for (let stored of [true, false]) {
      let { google, source } = setup([
        HEADER,
        taskRow({
          'Task ID': 'T-1',
          'Agent ID': 'worker-1',
          'Task': 'Finishing',
        }),
      ], {}, {
        history: [
          HEADER,
        ],
      });
      let alerts = [];
      let delivered = [];
      let runs = {
        ...dispatcher(),
        delivered: delivery => delivered.push(delivery),
      };
      let queue = queueFor(source, {
        dispatcher: runs,
        donePatch: {
          Status: 'Ready for Review',
        },
        onAlert: alert => alerts.push(alert),
      });
      await queue.poll();
      runs.report = {
        state: 'done',
        output: 'The result',
      };
      google.state.failNextWrite = stored ? 'after' : 'before';
      await queue.poll();
      let [row] = google.state.grid.splice(1, 1);
      if (stored) row[HEADER.indexOf('Status')] = 'Done';
      google.state.history.push(row);
      let before = structuredClone(google.state.history);
      google.state.writes.length = 0;

      let result = await queue.poll();

      assert.deepEqual(result.finished.map(item => [item.taskId, item.state]), [['T-1', 'done']]);
      assert.deepEqual(delivered.map(item => item.output), stored ? ['The result'] : []);
      assert.deepEqual(alerts.map(alert => alert.reason), [
        'write_unconfirmed',
        ...(stored ? [] : ['write_dropped']),
        'task_done',
      ]);
      await queue.poll();
      assert.equal(alerts.length, stored ? 2 : 3);
      assert.deepEqual(google.state.writes, []);
      assert.deepEqual(google.state.history, before);
      fs.rmSync(path.join(tmpDir, 'state-inst-a'), {
        recursive: true,
      });
    }
  });

  // The result write gets no answer; then a person edits the row and moves it to the history tab.
  async function archiveUnconfirmed({ stored, edit, header = HEADER, fields = FIELDS }) {
    let { google, source } = setup([
      header,
      taskRow({
        'Task ID': 'T-1',
        'Agent ID': 'worker-1',
        'Task': 'Finishing',
      }, header),
    ], {}, {
      history: [
        header,
      ],
    });
    let alerts = [];
    let delivered = [];
    let events = [];
    let runs = {
      ...dispatcher(),
      delivered: delivery => delivered.push(delivery.state),
      async applyEvent(sessionId, task, event) {
        events.push([sessionId, event.kind]);
        return {};
      },
    };
    let queue = queueFor(source, {
      dispatcher: runs,
      fields,
      donePatch: {
        Status: 'Done',
      },
      onAlert: alert => alerts.push(alert.reason),
    });
    await queue.poll();
    runs.report = 'done';
    google.state.failNextWrite = stored ? 'after' : 'before';
    await queue.poll();
    let [row] = google.state.grid.splice(1, 1);
    for (let [name, value] of Object.entries(edit)) row[header.indexOf(name)] = value;
    google.state.history.push(row);
    google.state.writes.length = 0;
    let result = await queue.poll();
    await queue.poll();
    assert.deepEqual(google.state.writes, []);
    return {
      alerts,
      delivered,
      events,
      finished: result.finished,
    };
  }

  it('counts an archived result as delivered only by its own text when columns are shared', async () => {
    let shared = {
      header: HEADER.filter(name => name !== 'Claim' && name !== 'Session'),
      fields: {
        ...FIELDS,
        claim: 'Notification',
        session: 'Output',
      },
    };
    let lost = await archiveUnconfirmed({
      ...shared,
      stored: false,
      edit: {
        Notification: '',
        Status: 'Done',
      },
    });
    assert.deepEqual(lost.delivered, []);
    assert.deepEqual(lost.alerts, ['write_unconfirmed', 'write_dropped', 'task_done']);
    fs.rmSync(path.join(tmpDir, 'state-inst-a'), {
      recursive: true,
    });

    let kept = await archiveUnconfirmed({
      ...shared,
      stored: true,
      edit: {},
    });
    assert.deepEqual(kept.delivered, ['done']);
    assert.deepEqual(kept.alerts, ['write_unconfirmed', 'task_done']);
  });

  it('cancels a task with an unconfirmed result whose row was rejected and archived', async () => {
    for (let stored of [true, false]) {
      let outcome = await archiveUnconfirmed({
        stored,
        edit: {
          Status: 'Rejected',
        },
      });
      assert.deepEqual(outcome.events, [['session-T-1', 'cancellation']]);
      assert.deepEqual(outcome.finished, []);
      assert.deepEqual(outcome.alerts, ['write_unconfirmed']);
      fs.rmSync(path.join(tmpDir, 'state-inst-a'), {
        recursive: true,
      });
    }
  });

  it('repeats an unconfirmed progress write only when it is not on its row, also after a restart', async () => {
    for (let moved of [false, true]) {
      let { google, source } = setup([
        RUN_HEADER,
        ...['T-1', 'T-2'].map((id, index) => taskRow({
          'Task ID': id,
          'Agent ID': `worker-${index + 1}`,
          'Task': 'Measure',
        }, RUN_HEADER)),
      ]);
      let runs = dispatcher();
      let start = () => queueFor(source, {
        dispatcher: runs,
        fields: RUN_FIELDS,
      });
      await start().poll();
      google.state.writes.length = 0;
      runs.report = {
        state: 'running',
        progress: 40,
        stage: 'Execute: API',
      };
      refuseChecks(google, 1, moved ? () => moveDown(google) : undefined);
      await start().poll();

      await start().poll();
      await start().poll();

      assert.deepEqual(writtenRows(google), moved ? [2, 3] : [2]);
      let row = google.records().find(item => item['Task ID'] === 'T-1');
      assert.deepEqual([row.Stage, row.Progress], ['Execute: API', '40%']);
      fs.rmSync(path.join(tmpDir, 'state-inst-a'), {
        recursive: true,
      });
    }
  });

  it('starts a task whose claim or start write was not confirmed once the row shows it', async () => {
    for (let write of [1, 2]) {
      let { google, source } = setup([
        HEADER,
        taskRow({
          'Task ID': 'T-1',
          'Agent ID': 'worker-1',
          'Status': 'New',
          'Task': 'Begin',
        }),
      ]);
      let runs = dispatcher();
      let queue = queueFor(source, {
        dispatcher: runs,
        eligibleStatuses: ['New'],
        claimedPatch: {
          Status: 'In progress',
        },
      });
      if (write === 1) refuseChecks(google, 1);
      else google.state.beforeNextWrite = () => refuseChecks(google, 1);

      await queue.poll();
      if (write === 2) assert.deepEqual(runs.starts, []);
      await queue.poll();

      assert.equal(runs.starts.length, 1);
      assert.equal(google.records()[0].Status, 'In progress');
      assert.equal(google.records()[0].Session, 'session-T-1');
      assert.equal(google.state.writes.length, 3);
      fs.rmSync(path.join(tmpDir, 'state-inst-a'), {
        recursive: true,
      });
    }
  });

  it('counts a write as done when its row moved only afterwards', async () => {
    let { google, runs, queue, alerts } = setupMoving([
      taskRow({
        'Task ID': 'T-2',
        'Task': 'Beside it',
      }),
    ]);
    await queue.poll();
    runs.report = 'done';
    google.state.afterNextWrite = () => {
      google.state.grid.push(...google.state.grid.splice(1, 1));
    };

    assert.equal((await queue.poll()).finished.length, 1);
    assert.equal(google.records()[1].Status, 'Done');
    assert.equal(google.records()[0].Status, '');
    assert.deepEqual(alerts.map(alert => alert.reason), [
      'task_done',
    ]);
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

describe('google sheets new rows', () => {
  it('writes nothing when someone fills the free row before the write', async () => {
    let google = createFakeGoogle({
      spreadsheetId: SPREADSHEET_ID,
      sheet: SHEET,
      grid: [
        HEADER,
      ],
    });
    google.state.accessTokens.add('token');
    let gridReads = 0;
    let transport = createRestSheetsTransport({
      spreadsheetId: SPREADSHEET_ID,
      getAccessToken: async () => 'token',
      fetch: async (url, init) => {
        let response = await google.fetch(url, init);
        if (String(url).includes('ranges=') && ++gridReads === 1) {
          google.state.grid.push(taskRow({
            Task: 'Typed meanwhile',
          }));
        }
        return response;
      },
    });
    let source = createGoogleSheetsTaskSource({
      type: 'google-sheets',
      spreadsheetId: SPREADSHEET_ID,
      sheet: SHEET,
    }, {
      transport,
    });
    let patch = {
      'Task ID': 'T-1',
      'Task': 'New',
    };
    await assert.rejects(source.appendRow(patch, 'Task ID'), {
      code: 'row_changed',
    });
    assert.deepEqual(google.state.writes, []);
    let result = await source.appendRow(patch, 'Task ID');
    assert.equal(result.rowKey, '3');
    assert.equal(result.created, true);
    assert.deepEqual(google.state.grid[1], taskRow({
      Task: 'Typed meanwhile',
    }));
    assert.equal(google.state.grid[2][HEADER.indexOf('Task ID')], 'T-1');
  });
});

describe('google sheets write failures', () => {
  it('counts only a clear refusal as not written', () => {
    let failure = (code, message, status) => Object.assign(new Error(message), { code, status });
    for (let error of [
      failure('google_auth_required', ''),
      failure('mcp_error', '', 404),
      failure('tool_error', 'update_spreadsheet: INVALID_ARGUMENT'),
    ]) assert.equal(isRefused(error), true);
    for (let error of [
      new TypeError('fetch failed'),
      failure('mcp_error', 'closed the event stream without an answer'),
      failure('mcp_error', '', 502),
      failure('tool_error', 'update_spreadsheet: DEADLINE_EXCEEDED'),
      failure(undefined, '', 408),
    ]) assert.equal(isRefused(error), false);
  });
});

describe('google sheets cell values', () => {
  let at = (epochMs, timeZone) => sheetCellValue({
    type: 'time',
    epochMs,
    dateOnly: false,
  }, timeZone);
  let noon = (month, day) => Date.UTC(2026, month, day, 12);

  it('follows the zone through daylight saving and reads offset zones', () => {
    assert.equal(at(noon(0, 15), 'America/New_York'), serial(2026, 0, 15, 7));
    assert.equal(at(noon(6, 15), 'America/New_York'), serial(2026, 6, 15, 8));
    assert.equal(at(noon(6, 15), 'GMT-07:00'), serial(2026, 6, 15, 5));
  });

  it('keeps text as text', () => {
    assert.equal(sheetCellValue('0012', null), '0012');
    assert.equal(sheetCellValue(undefined, null), '');
  });
});
