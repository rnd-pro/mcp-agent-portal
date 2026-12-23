import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createArchiveRules, rowName } from '../../src/node/tracker-queue/archive-rules.js';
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

let NOTED = ruled('Work', {
  note: 'A note of the owner',
});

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
  let queueFile = ending => {
    let name = fs.readdirSync(path.join(dir, 'queue')).find(item => item.endsWith(ending));
    return name && path.join(dir, 'queue', name);
  };
  let backups = () => {
    let folder = queueFile('-backup');
    return folder ? fs.readdirSync(folder) : [];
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
      row(19, { 'Task ID': 'portal-proposals:summary' }),
      row(20),
      row(21, { 'Task #': '' }),
      row(22, {
        'Task ID': '',
      }),
    ];
    useSheet(kept);
    let queue = createQueue();
    await polls(queue, 4);
    assert.deepEqual(queue.archiveStatus().held.map(({ taskId, reason }) => [taskId, reason]).slice(1), [
      ['T-10', 'it has no finish date'],
      ['T-11', 'its progress is not 100 %'],
      ['T-12', '"Claim" holds a claim'],
      ['T-13', '"Extra" holds a claim'],
      ['T-14', 'its notification waits for the owner'],
      ['T-15', '"Input" ends with a question'],
      ['T-20', 'its card is open or still works'],
      [queue.archiveStatus().held.at(-1).taskId, 'it has no task ID'],
    ]);
    assert.deepEqual([queue.archiveStatus().held[0].reason, queue.archiveStatus().held[0].taskId], ['it has no task number', 'T-21']);
    assert.equal(google.state.history.length, 1);
    assert.equal(google.state.writes.length, 0);
    assert.equal(google.state.grid.length, kept.length + 1);
  });

  it('moves a finished row that an open row names as related', async () => {
    useSheet([
      row(1),
      row(2, {
        ...OPEN,
        Related: '#1, T-1',
      }),
    ]);
    await polls(createQueue(), 2);
    assert.deepEqual(historyIds(), ['T-1']);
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
    assert.deepEqual(await queue.restoreArchived('T-99'), {
      ok: false,
      reason: 'no_backup',
    });

    await polls(createQueue(), 3);
    assert.deepEqual(taskIds(), ['T-1', 'T-4', 'T-9'], 'a restored row stays until it changes');
    google.state.grid[2][4] = 'Finished again';
    await polls(createQueue(), 2);
    assert.deepEqual(historyIds(), ['T-4']);
  });

  it('brings the row back as it is on the history tab, not as it was saved', async () => {
    useSheet([row(4)]);
    let queue = createQueue();
    await polls(queue, 2);
    google.state.history[1][4] = ruled('Changed by the owner', { note: 'why' });
    assert.deepEqual(await queue.restoreArchived('T-4'), { ok: true });
    assert.deepEqual(google.state.grid[1][4], ruled('Changed by the owner', { note: 'why' }));
    assert.deepEqual(historyIds(), []);
  });

  it('restores nothing for a task that is on the task tab or twice on the history tab', async () => {
    useSheet([row(4)]);
    let queue = createQueue();
    await polls(queue, 2);
    let writes = google.state.writes.length;
    google.state.history.push(row(4));
    assert.equal((await queue.restoreArchived('T-4')).ok, false);
    google.state.history.pop();
    google.state.grid.push(row(4));
    assert.deepEqual(await queue.restoreArchived('T-4'), {
      ok: false,
      reason: 'row_present',
    });
    assert.equal(google.state.writes.length, writes);
  });

  it('finds the backup by the whole task ID', async () => {
    useSheet([row(1, { 'Task ID': 'T-1~2' })]);
    let queue = createQueue();
    await polls(queue, 2);
    google.state.history.splice(1, 1);
    assert.deepEqual(await queue.restoreArchived('T-1'), {
      ok: false,
      reason: 'no_backup',
    });
    assert.deepEqual(await queue.restoreArchived('T-1~2'), { ok: true });
    assert.deepEqual(taskIds(), ['T-1~2']);
  });

  it('moves notes and smart chips with the row, both ways', async () => {
    let noted = row(1);
    noted[4] = NOTED;
    noted[11] = ruled('@file', { chipRuns: [{ chip: { richLinkProperties: { uri: 'https://example.test/f' } } }] });
    useSheet([noted]);
    let queue = createQueue();
    await polls(queue, 2);
    assert.deepEqual(reasons(), []);
    assert.deepEqual(google.state.history[1], noted);
    assert.deepEqual(await queue.restoreArchived('T-1'), { ok: true });
    assert.deepEqual(google.state.grid[1], noted);

    google.state.grid[1][5] = 'changed';
    await polls(queue, 2);
    google.state.history.splice(1, 1);
    assert.deepEqual(await queue.restoreArchived('T-1'), { ok: true });
    assert.deepEqual([4, 11].map(index => google.state.grid[1][index]), [noted[4], noted[11]], 'from the backup');
  });

  for (let [part, spoil] of Object.entries({
    note: cells => { cells[4] = ruled('Work 1', { note: 'other' }); },
    format: cells => { cells[4] = ruled('Work 1', { format: { bold: true } }); },
    validation: cells => { cells[4] = ruled('Work 1', { validation: { strict: true } }); },
    value: cells => { cells[4] = formula('=D2', 'Work 1'); },
  })) {
    it(`stops when only the ${part} of a cell differs after the move`, async () => {
      useSheet([row(1)]);
      let queue = createQueue();
      await polls(queue, 1);
      google.state.afterNextWrite = () => spoil(google.state.history[1]);
      await polls(queue, 1);
      assert.deepEqual(reasons(), ['archive_stopped']);
    });
  }

  it('stops when the copy loses a smart chip', async () => {
    let chip = row(1);
    chip[4] = ruled('Work 1', { chipRuns: [{ chip: {} }] });
    useSheet([chip]);
    google.state.pasteDropsChips = true;
    await polls(createQueue(), 2);
    assert.deepEqual(reasons(), ['archive_stopped']);
  });

  let shiftedIn = {
    'with an ID': [row(3, OPEN), 'T-3'],
    'without an ID': [row(3, { ...OPEN, 'Task ID': '' }), '#3'],
    'without an ID or number': [row(3, { ...OPEN, 'Task ID': '', 'Task #': '' }), null],
  };
  for (let [kind, [cells, known]] of Object.entries(shiftedIn)) {
    for (let failure of [null, 'after']) {
      it(`names a row ${kind} that a shift moved instead, and brings it back whole (${failure ?? 'answered'})`, async () => {
        let intended = row(1);
        intended[4] = NOTED;
        let other = [...cells];
        other[4] = ruled('Other', { note: 'Another note' });
        useSheet([
          intended,
          other,
        ]);
        let queue = createQueue();
        await polls(queue, 1);
        google.state.beforeNextWrite = () => google.state.grid.splice(1, 0, google.state.grid.pop());
        google.state.failNextWrite = failure;
        await polls(queue, 2);
        assert.equal(reasons().at(-1), 'archive_stopped');
        assert.equal(taskIds().length, 1);
        let name = known ?? alerts.at(-1).message.match(/row:[0-9a-f]+/)[0];
        assert.ok(alerts.at(-1).message.includes(name));
        assert.deepEqual(await queue.restoreArchived(name), { ok: true });
        assert.equal(google.state.history.length, 1);
        assert.deepEqual(google.state.grid.slice(1).sort(), [intended, other].sort());
      });
    }
  }

  it('writes a row that is gone from both tabs from its backup, unless the columns changed', async () => {
    useSheet([
      row(1, OPEN),
      richRow(),
    ]);
    let queue = createQueue();
    await polls(queue, 2);
    google.state.history.splice(1, 1);
    google.state.grid.splice(1, 1);
    for (let tab of [google.state.grid, google.state.history]) tab[0] = [...HEADER.slice(0, -1), 'Renamed'];
    assert.deepEqual(await queue.restoreArchived('T-4'), {
      ok: false,
      reason: 'header_changed',
    });
    for (let tab of [google.state.grid, google.state.history]) tab[0] = HEADER;
    assert.deepEqual(await queue.restoreArchived('T-4'), { ok: true });
    assert.deepEqual(taskIds(), ['T-4']);
    assert.equal(google.state.grid[1][11].formula, '=D2&" ok"', 'one row higher than before');
    assert.deepEqual(google.state.grid[1][3], richRow()[3]);
  });

  it('stops when a shift moved an empty row instead', async () => {
    useSheet([row(1)]);
    let queue = createQueue();
    await polls(queue, 1);
    google.state.beforeNextWrite = () => google.state.grid.splice(1, 0, []);
    await polls(queue, 1);
    assert.deepEqual(reasons(), ['archive_stopped']);
    assert.deepEqual(taskIds(), ['T-1']);
  });

  it('keeps a note that the owner wrote on a row after a shift moved it', async () => {
    useSheet([
      row(1),
      row(2, OPEN),
    ]);
    let queue = createQueue();
    await polls(queue, 1);
    google.state.beforeNextWrite = () => google.state.grid.splice(1, 0, google.state.grid.pop());
    await polls(queue, 1);
    google.state.history[1][4] = ruled('Work 2', { note: 'new' });
    assert.deepEqual(await queue.restoreArchived('T-2'), { ok: true });
    assert.deepEqual(google.state.grid.find(cells => cells[1] === 'T-2')[4], ruled('Work 2', { note: 'new' }));
  });

  it('restores none of two equal rows without an ID or number', async () => {
    let twin = row(1, {
      'Task ID': '',
      'Task #': '',
    });
    useSheet([row(1)], [HEADER, twin, twin]);
    let name = rowName(HEADER, twin, {
      id: 'Task ID',
      number: 'Task #',
    });
    assert.equal((await createQueue().restoreArchived(name)).reason, 'blocked');
    assert.deepEqual(google.state.writes, []);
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
    assert.match(alerts[0].message, /formattedValue of "Task" differs/);
  });

  let blockedSheets = {
    'the header rows differ': () => useSheet([row(1)], [[...HEADER.slice(0, -1), 'Other']]),
    'the history tab has one column more': () => useSheet([row(1)], [[...HEADER, 'More']]),
    'the history tab is missing': () => useSheet([row(1)], null),
    'a number is on both tabs': () => useSheet([row(1)], [HEADER, row(1, { 'Task ID': 'T-X' })]),
    'the row has a text beside the header': () => useSheet([[...row(1), 'beside']]),
    'a formula of another cell fills the row': () => useSheet([[...row(1).slice(0, 11), filledByFormula('x')]]),
    'a formula of the row reads another row': () => useSheet([[...row(1).slice(0, 11), formula('=D2&$D9', 'x')]]),
    'an array formula stands below the tasks': () => useSheet([row(1), row(5, OPEN), [formula('=UNIQUE(B2:B9)', 'x')]]),
    'an open row has a text beside the header': () => useSheet([row(1), [...row(2, OPEN), 'beside']]),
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

  it('moves nothing when the row changes after the poll read it', async () => {
    useSheet([row(1)]);
    let { readSheets } = createRestSheetsTransport({
      spreadsheetId: 'test-spreadsheet',
      getAccessToken: async () => 'token',
      fetch: google.fetch,
    });
    let queue = createQueue({
      transport: {
        async readSheets(...args) {
          if (!google.state.writes.length) google.state.grid[1][3] = 'New';
          return readSheets(...args);
        },
      },
    });
    await polls(queue, 2);
    assert.deepEqual(google.state.writes, []);
    assert.deepEqual(taskIds(), ['T-1']);
  });

  let spoiled = {
    'an ID is there twice': [() => google.state.grid.push(row(8, { 'Task ID': 'T-2' })), /T-2 is there more than once/],
    'a number is there twice': [() => google.state.grid.push(row(2, { 'Task ID': 'T-8' })), /#2 is there more than once/],
    'another row is gone': [() => google.state.grid.pop(), /T-2, #2 is gone/],
    'the row is on neither tab': [() => google.state.history.pop(), /neither tab/],
  };
  for (let [name, [spoil, message]] of Object.entries(spoiled)) {
    it(`stops when after the move ${name}`, async () => {
      useSheet([
        row(1),
        row(2, OPEN),
      ]);
      let queue = createQueue();
      await polls(queue, 1);
      google.state.afterNextWrite = spoil;
      await polls(queue, 1);
      assert.deepEqual(reasons(), ['archive_stopped']);
      assert.match(alerts[0].message, message);
      assert.match(queue.archiveStatus().stopped, message);
    });
  }

  it('answers a restore as failed when the row differs afterwards, and stops', async () => {
    useSheet([row(1)]);
    let queue = createQueue();
    await polls(queue, 2);
    google.state.afterNextWrite = () => { google.state.grid[1][4] = 'Broken'; };
    let { ok, reason } = await queue.restoreArchived('T-1');
    assert.deepEqual([ok, reason], [false, 'restored_row_differs']);
    assert.deepEqual(reasons(), ['archive_stopped']);
  });

  it('restores nothing while a poll runs or a move is not compared yet', async () => {
    useSheet([row(1)]);
    let queue = createQueue();
    await polls(queue, 1);
    google.state.failNextWrite = 'after';
    let poll = polls(queue, 1);
    assert.deepEqual(await queue.restoreArchived('T-1'), {
      ok: false,
      reason: 'busy',
    });
    await poll;
    assert.deepEqual(await queue.restoreArchived('T-1'), {
      ok: false,
      reason: 'move_unsettled',
    });
    await polls(queue, 1);
    assert.deepEqual(await queue.restoreArchived('T-1'), { ok: true });
  });

  it('compares an open move also after the setting was turned off', async () => {
    useSheet([
      row(1),
      row(2, OPEN),
    ]);
    let queue = createQueue();
    await polls(queue, 1);
    google.state.failNextWrite = 'after';
    await polls(queue, 1);
    google.state.history[1][4] = 'Broken';
    let off = createQueue({ archiveBy: null });
    await polls(off, 1);
    assert.equal(reasons().at(-1), 'archive_stopped');
    await polls(off, 1);
    assert.equal(off.archiveStatus().stopped, null);
  });

  it('keeps the backups private, for 90 days, also when nothing moves any more', async () => {
    useSheet([row(1)]);
    let queue = createQueue();
    await polls(queue, 2);
    let [name] = backups();
    assert.equal(fs.statSync(path.join(queueFile('-backup'), name)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(queueFile('-backup')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(queueFile('-archive.json')).mode & 0o777, 0o600);
    clock += 89 * 24 * 60 * 60_000;
    await polls(queue, 1);
    assert.equal(backups().length, 1);
    clock += 2 * 24 * 60 * 60_000;
    await polls(queue, 1);
    assert.equal(backups().length, 0);
  });

  it('needs the REST access', async () => {
    useSheet([row(1)]);
    await polls(createQueue({ transport: { readSheets: undefined } }), 3);
    assert.deepEqual(reasons(), ['archive_blocked']);
    assert.deepEqual(taskIds(), ['T-1']);
  });

  it('keeps the queue polling when the archive state is damaged', async () => {
    useSheet([row(1)]);
    let queue = createQueue();
    await polls(queue, 1);
    fs.writeFileSync(queueFile('-archive.json'), '{');
    await polls(queue, 2);
    assert.deepEqual(reasons(), ['archive_failed']);
    assert.deepEqual(taskIds(), ['T-1']);
  });
});

describe('what holds a finished row on the task tab', () => {
  let task = {
    taskId: 'T-1',
    status: 'Rejected',
    hasExplicitId: true,
    fields: {
      'Task #': '1',
      'Input': 'Is it?',
    },
  };

  function reason({ entry, openWrite, dispatcher = {} } = {}) {
    let finishedRows = createArchiveRules({
      fields: {},
      numberField: 'Task #',
      questionFields: ['Input'],
      notifications: {
        waiting: 'Waiting: {reason}',
        decision: 'Needs decision: {reason}',
      },
      dispatcher,
      journal: {
        get: () => ({
          state: 'done',
          fingerprint: 'read',
          ...entry,
        }),
        openWrite: () => openWrite,
      },
      inputFingerprint: () => 'read',
    });
    return finishedRows([task])[0].reason;
  }

  let located = (card, rests) => ({
    locate: () => ({
      card,
      problem: null,
    }),
    ...(rests === undefined ? {} : { rests: () => rests }),
  });

  it('is the work, a result or a write of this queue that is not over', () => {
    assert.equal(reason(), null, 'the last run has read the question');
    assert.match(reason({ entry: { fingerprint: 'older' } }), /question/);
    for (let state of ['claiming', 'claimed', 'running']) assert.match(reason({ entry: { state } }), /still works/);
    assert.match(reason({ entry: { delivery: {} } }), /not confirmed/);
    assert.match(reason({ openWrite: {} }), /not confirmed/);
  });

  it('is a card that is open, still works or cannot be named', () => {
    assert.equal(reason({ dispatcher: located(null) }), null);
    assert.equal(reason({ dispatcher: located({ closed: true }) }), null);
    assert.match(reason({ dispatcher: located({ closed: false }) }), /card/);
    assert.match(reason({ dispatcher: located({ closed: true }, false) }), /card/);
    assert.equal(reason({
      dispatcher: {
        locate: () => ({
          card: null,
          problem: 'Several cards.',
        }),
      },
    }), 'Several cards.');
  });
});
