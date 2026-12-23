import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createGoogleSheetsTaskSource } from '../../src/node/tracker-queue/google-sheets-source.js';
import { createRestSheetsTransport } from '../../src/node/tracker-queue/google-sheets-transports.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { createFakeGoogle, filledByFormula, formula, ruled } from './fixtures/fake-google-sheets.js';
import { trackerBudget } from './fixtures/tracker-host.js';

const SHEET = 'Agent tasks';
const INSTALLATION = 'inst-1';
const HEADER = [
  'Task #',
  'Task ID',
  'Agent ID',
  'Status',
  'Task',
  'Input',
  'Progress',
  'Finished',
  'Notification',
  'Claim',
  'Related',
  'Extra',
];
const NOW = Date.UTC(2026, 6, 1);
const FOREIGN_CLAIM = 'w9@other #abc123 until 2026-06-01T10:00:00.000Z';

function row(number, patch = {}) {
  let fields = {
    'Task #': `#${number}`,
    'Task ID': `T-${number}`,
    'Agent ID': 'w1',
    'Status': 'Done',
    'Task': `Work ${number}`,
    'Progress': '100%',
    'Finished': '2026-06-30 10:00',
    ...patch,
  };
  return HEADER.map(name => fields[name] ?? '');
}

const OPEN = {
  Status: 'Paused',
  Progress: '',
  Finished: '',
};

describe('automatic archiving of finished tracker rows', () => {
  let dir;
  let google;
  let alerts;
  let cards;
  let held;
  let clock;
  let logError;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-archive-'));
    alerts = [];
    cards = {};
    held = false;
    clock = NOW;
    logError = console.error;
    console.error = () => {};
  });

  afterEach(() => {
    console.error = logError;
    fs.rmSync(dir, {
      recursive: true,
      force: true,
    });
  });

  function useSheet(rows, history = [HEADER]) {
    google = createFakeGoogle({
      spreadsheetId: 'test-spreadsheet',
      sheet: SHEET,
      grid: [
        HEADER,
        ...rows,
      ],
      history: history ?? undefined,
    });
    google.state.accessTokens.add('token');
  }

  function createQueue({ archiveBy = INSTALLATION, transport = {}, ...options } = {}) {
    let source = createGoogleSheetsTaskSource({
      spreadsheetId: 'test-spreadsheet',
      sheet: SHEET,
      ...(archiveBy ? { archiveBy } : {}),
    }, {
      transport: {
        ...createRestSheetsTransport({
          spreadsheetId: 'test-spreadsheet',
          getAccessToken: async () => 'token',
          fetch: google.fetch,
        }),
        ...transport,
      },
    });
    return createTrackerQueue({
      source,
      readBudget: trackerBudget,
      dispatcher: {
        start: async task => ({ sessionId: `card-${task.taskId}` }),
        status: async () => 'running',
        locate: task => ({
          card: cards[task.taskId] ?? null,
          problem: null,
        }),
        rests: sessionId => sessionId !== 'open-card',
      },
      workerId: 'w1',
      installationId: INSTALLATION,
      stateDir: path.join(dir, 'queue'),
      fields: {
        id: 'Task ID',
        assignee: 'Agent ID',
        status: 'Status',
        title: 'Task',
        description: 'Input',
        progress: 'Progress',
        finishedAt: 'Finished',
        notification: 'Notification',
        claim: 'Claim',
        session: '',
        output: '',
      },
      cardFields: {
        taskNumber: 'Task #',
        related: 'Related',
      },
      contextFields: ['Input'],
      claimsHeld: () => held,
      settleMs: 20,
      maxWriteLagMs: 10,
      now: () => clock,
      onAlert: alert => alerts.push(alert),
      ...options,
    });
  }

  async function polls(queue, count) {
    for (let index = 0; index < count; index += 1) {
      clock += 1000;
      await queue.poll();
    }
  }

  let idsOf = rows => rows.slice(1).map(cells => cells[1]?.value ?? cells[1]);
  let taskIds = () => idsOf(google.state.grid);
  let historyIds = () => idsOf(google.state.history);
  let reasons = () => alerts.map(alert => alert.reason);
  let backups = () => {
    let queueDir = path.join(dir, 'queue');
    let folder = fs.readdirSync(queueDir).find(name => name.endsWith('-backup'));
    return folder ? fs.readdirSync(path.join(queueDir, folder)) : [];
  };

  it('moves finished rows one per poll after two unchanged polls, into the number order of the history tab', async () => {
    useSheet([
      row(7),
      row(3, {
        Status: 'Rejected',
        Progress: '',
        Finished: '',
        'Agent ID': 'someone-else',
      }),
      row(5, OPEN),
    ], [
      HEADER,
      row(2),
      row(6),
    ]);
    let queue = createQueue();
    await polls(queue, 1);
    assert.deepEqual(historyIds(), ['T-2', 'T-6'], 'seen once');
    await polls(queue, 1);
    assert.deepEqual(historyIds(), ['T-2', 'T-3', 'T-6']);
    await polls(queue, 3);
    assert.deepEqual(historyIds(), ['T-2', 'T-3', 'T-6', 'T-7']);
    assert.deepEqual(taskIds(), ['T-5']);
    assert.deepEqual(google.state.history[2], row(3, {
      Status: 'Rejected',
      Progress: '',
      Finished: '',
      'Agent ID': 'someone-else',
    }));
    assert.equal(google.state.writes.length, 2);
    assert.deepEqual(alerts, []);
  });

  it('leaves every row that is not finished or that something still needs', async () => {
    cards['T-20'] = { sessionId: 'open-card' };
    let kept = [
      ...['New', 'Draft', 'Paused', 'Waiting for user', 'Ready for Review', 'In progress', '']
        .map((Status, index) => row(index + 1, {
          Status,
          'Agent ID': 'w2',
        })),
      row(10, { Finished: '' }),
      row(11, { Progress: '95%' }),
      row(12, { Claim: FOREIGN_CLAIM }),
      row(13, { Extra: `held: ${FOREIGN_CLAIM}` }),
      row(14, { Notification: 'Needs decision: which one' }),
      row(15, { Input: 'Do it.\nIs that all?' }),
      row(16),
      row(17, {
        ...OPEN,
        Related: '#16, T-18',
      }),
      row(18),
      row(19, { 'Task ID': 'portal-proposals:summary' }),
      row(20),
      row(21, { 'Task #': '' }),
      row(22, {
        'Task ID': '',
      }),
    ];
    useSheet(kept);
    await polls(createQueue(), 4);
    assert.equal(google.state.history.length, 1);
    assert.equal(google.state.writes.length, 0);
    assert.equal(google.state.grid.length, kept.length + 1);
  });

  it('is off without the setting, for another installation and while intake is held', async () => {
    useSheet([row(1)]);
    await polls(createQueue({ archiveBy: null }), 3);
    await polls(createQueue({ archiveBy: 'inst-2' }), 3);
    held = true;
    await polls(createQueue(), 3);
    assert.deepEqual(taskIds(), ['T-1']);
    assert.deepEqual(alerts, []);
  });

  it('starts the two polls again when a row changes', async () => {
    useSheet([row(1)]);
    let queue = createQueue();
    await polls(queue, 1);
    google.state.grid[1][4] = 'Edited';
    await polls(queue, 1);
    assert.deepEqual(taskIds(), ['T-1']);
    await polls(queue, 1);
    assert.deepEqual(historyIds(), ['T-1']);
  });

  function richRow() {
    let cells = row(4);
    cells[3] = ruled('Done', {
      format: { backgroundColor: { green: 1 } },
      validation: { condition: { type: 'ONE_OF_LIST' } },
    });
    cells[11] = formula('=D3&" ok"', 'Done ok');
    return cells;
  }

  it('keeps formulas, formats and validation, and brings a row back from its backup', async () => {
    useSheet([
      row(1, OPEN),
      richRow(),
      row(9, OPEN),
    ]);
    let queue = createQueue();
    await polls(queue, 2);
    assert.deepEqual(historyIds(), ['T-4']);
    assert.deepEqual(google.state.history[1][3], richRow()[3]);
    assert.equal(google.state.history[1][11].formula, '=D2&" ok"');

    assert.deepEqual(await queue.restoreArchived('T-4'), { ok: true });
    assert.deepEqual(taskIds(), ['T-1', 'T-4', 'T-9']);
    assert.deepEqual(historyIds(), []);
    assert.deepEqual(google.state.grid[2][3], richRow()[3]);
    assert.equal(google.state.grid[2][11].formula, '=D3&" ok"');
    assert.deepEqual(await queue.restoreArchived('T-4'), {
      ok: false,
      reason: 'row_present',
    });
    assert.deepEqual(await queue.restoreArchived('T-9'), {
      ok: false,
      reason: 'no_backup',
    });

    await polls(createQueue(), 3);
    assert.deepEqual(taskIds(), ['T-1', 'T-4', 'T-9'], 'a restored row stays until it changes');
    google.state.grid[2][4] = 'Finished again';
    await polls(createQueue(), 2);
    assert.deepEqual(historyIds(), ['T-4']);
  });

  it('brings a row back that is gone from both tabs', async () => {
    useSheet([
      row(1, OPEN),
      richRow(),
    ]);
    let queue = createQueue();
    await polls(queue, 2);
    google.state.history.splice(1, 1);
    assert.deepEqual(await queue.restoreArchived('T-4'), { ok: true });
    assert.deepEqual(taskIds(), ['T-1', 'T-4']);
  });

  for (let [failure, stored] of [['before', false], ['after', true]]) {
    it(`settles a move without an answer after a restart (${stored ? 'stored' : 'not stored'})`, async () => {
      useSheet([
        row(1),
        row(2, OPEN),
      ]);
      let queue = createQueue();
      await polls(queue, 1);
      google.state.failNextWrite = failure;
      await polls(queue, 1);
      assert.deepEqual(reasons(), ['archive_failed']);
      assert.deepEqual(historyIds(), stored ? ['T-1'] : []);
      assert.equal(backups().length, 1);

      await polls(createQueue(), 4);
      assert.deepEqual(historyIds(), ['T-1']);
      assert.deepEqual(taskIds(), ['T-2']);
      assert.equal(google.state.writes.length, 1);
      assert.deepEqual(reasons(), ['archive_failed']);
    });
  }

  it('moves nothing when Google refuses, and tries again', async () => {
    useSheet([row(1)]);
    let queue = createQueue();
    await polls(queue, 1);
    google.state.failNextWrite = { status: 400 };
    await polls(queue, 1);
    assert.deepEqual(reasons(), ['archive_blocked']);
    assert.deepEqual(taskIds(), ['T-1']);
    assert.deepEqual(backups(), []);
    await polls(queue, 2);
    assert.deepEqual(historyIds(), ['T-1']);
  });

  it('stops for good when somebody moves rows during the move, until the setting was off', async () => {
    useSheet([
      row(1),
      row(2),
      row(3, OPEN),
    ]);
    let queue = createQueue();
    await polls(queue, 1);
    google.state.beforeNextWrite = () => google.state.grid.splice(1, 0, google.state.grid.pop());
    await polls(queue, 1);
    assert.deepEqual(reasons(), ['archive_stopped']);
    assert.deepEqual([...taskIds(), ...historyIds()].sort(), ['T-1', 'T-2', 'T-3'], 'no row is lost');
    let writes = google.state.writes.length;
    await polls(createQueue(), 3);
    assert.equal(google.state.writes.length, writes);
    assert.deepEqual(reasons(), ['archive_stopped', 'archive_stopped']);

    google.state.grid = [HEADER, row(1), row(2), row(3, OPEN)];
    google.state.history = [HEADER];
    await polls(createQueue({ archiveBy: null }), 1);
    await polls(createQueue(), 4);
    assert.ok(historyIds().includes('T-2'));
  });

  it('stops when a cell differs after the move', async () => {
    useSheet([row(1)]);
    let queue = createQueue();
    await polls(queue, 1);
    google.state.afterNextWrite = () => { google.state.history[1][4] = 'Broken'; };
    await polls(queue, 1);
    assert.deepEqual(reasons(), ['archive_stopped']);
    assert.match(alerts[0].message, /differs/);
  });

  let blockedSheets = {
    'the header rows differ': () => useSheet([row(1)], [[...HEADER.slice(0, -1), 'Other']]),
    'the history tab has one column more': () => useSheet([row(1)], [[...HEADER, 'More']]),
    'the history tab is missing': () => useSheet([row(1)], null),
    'a number is on both tabs': () => useSheet([row(1)], [HEADER, row(1, { 'Task ID': 'T-X' })]),
    'the row has a text beside the header': () => useSheet([[...row(1), 'beside']]),
    'a formula of another cell fills the row': () => useSheet([[...row(1).slice(0, 11), filledByFormula('x')]]),
    'the header holds an array formula': () => {
      useSheet([row(1)]);
      google.state.grid[0] = [...HEADER.slice(0, 11), formula('=ARRAYFORMULA(A1:A9)', 'Extra')];
    },
  };
  for (let [name, prepare] of Object.entries(blockedSheets)) {
    it(`moves nothing and alerts once when ${name}`, async () => {
      prepare();
      await polls(createQueue(), 4);
      assert.deepEqual(google.state.writes, []);
      assert.deepEqual(reasons(), ['archive_blocked']);
    });
  }

  it('needs the REST access', async () => {
    useSheet([row(1)]);
    await polls(createQueue({ transport: { batchUpdate: undefined } }), 3);
    assert.deepEqual(reasons(), ['archive_blocked']);
    assert.deepEqual(taskIds(), ['T-1']);
  });

  it('keeps the queue polling when the archive state is damaged', async () => {
    useSheet([row(1)]);
    let queue = createQueue();
    await polls(queue, 1);
    let queueDir = path.join(dir, 'queue');
    let file = fs.readdirSync(queueDir).find(name => name.endsWith('-archive.json'));
    fs.writeFileSync(path.join(queueDir, file), '{');
    await polls(queue, 2);
    assert.deepEqual(reasons(), ['archive_failed']);
    assert.deepEqual(taskIds(), ['T-1']);
  });
});
