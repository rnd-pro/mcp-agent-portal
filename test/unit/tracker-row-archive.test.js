import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createArchiveRules, rowName } from '../../src/node/tracker-queue/archive-rules.js';
import { rowProblem } from '../../src/node/tracker-queue/google-sheets-archive.js';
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
const REVIEW_HEADER = [
  ...HEADER,
  'Stage',
];
const REVIEW_TEXT = 'Work finished; waits for the owner\'s review.';
const NOW = Date.UTC(2026, 6, 1);
const FOREIGN_CLAIM = 'w9@other #abc123 until 2026-06-01T10:00:00.000Z';

function row(number, patch = {}, header = HEADER) {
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
  return header.map(name => fields[name] ?? '');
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

  function useSheet(rows, history = [HEADER], header = HEADER) {
    google = createFakeGoogle({
      spreadsheetId: 'test-spreadsheet',
      sheet: SHEET,
      grid: [
        header,
        ...rows,
      ],
      history: history ?? undefined,
      formats: {
        Progress: 'percent',
        Finished: 'datetime',
      },
    });
    google.state.accessTokens.add('token');
  }

  function createQueue({ archiveBy = INSTALLATION, transport = {}, dispatcher = {}, review = false, ...options } = {}) {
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
        ...dispatcher,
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
        ...(review ? { stage: 'Stage' } : {}),
      },
      ...(review ? {
        donePatch: { Status: 'Ready for Review' },
        claimedPatch: { Status: 'In progress' },
        statusEvents: { done: ['done'], cancel: [] },
        notifications: { review: REVIEW_TEXT },
      } : {}),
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
    noted[8] = ruled('Partly bold', { textFormatRuns: [{ format: { bold: true } }, { startIndex: 6 }] });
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
    assert.deepEqual([4, 8, 11].map(index => google.state.grid[1][index]), [noted[4], noted[8], noted[11]], 'from the backup');
  });

  for (let [part, spoil] of Object.entries({
    note: cells => { cells[4] = ruled('Work 1', { note: 'other' }); },
    format: cells => { cells[4] = ruled('Work 1', { format: { bold: true } }); },
    'text run': cells => { cells[4] = ruled('Work 1', { textFormatRuns: [{ startIndex: 2 }] }); },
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

  it('writes the link of a whole cell and links inside a text from the backup', async () => {
    let linked = row(1);
    linked[4] = ruled('Work 1', {
      format: {
        textFormat: {
          bold: true,
          link: { uri: 'https://example.test/whole' },
        },
      },
    });
    linked[5] = ruled('See one and two', {
      textFormatRuns: [
        {
          startIndex: 4,
          format: { link: { uri: 'https://example.test/one' } },
        },
        { startIndex: 7 },
        {
          startIndex: 12,
          format: { link: { uri: 'https://example.test/two' } },
        },
      ],
    });
    useSheet([linked]);
    let queue = createQueue();
    await polls(queue, 2);
    google.state.history.pop();
    assert.deepEqual(await queue.restoreArchived('T-1'), { ok: true });
    assert.deepEqual(google.state.grid[1], linked);
    assert.deepEqual(alerts, []);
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

  describe('after a shift made a restore take another row', () => {
    let queue;
    let other;

    beforeEach(async () => {
      let intended = row(1);
      intended[4] = NOTED;
      other = row(9);
      other[4] = ruled('Other', { note: 'Another note' });
      useSheet([intended], [HEADER, other]);
      queue = createQueue();
      await polls(queue, 2);
      google.state.beforeNextWrite = () => google.state.history.splice(1, 0, google.state.history.pop());
      assert.equal((await queue.restoreArchived('T-1')).reason, 'restored_row_differs');
      assert.deepEqual(taskIds(), ['T-9']);
      assert.match(alerts.at(-1).message, /T-9 changed the tab/);
    });

    it('takes that row back with its own note, and then restores the right one', async () => {
      assert.deepEqual(await queue.restoreArchived('T-9'), { ok: true });
      assert.deepEqual(google.state.history.find(cells => cells[1] === 'T-9'), other);
      assert.deepEqual(taskIds(), []);
      assert.deepEqual(await queue.restoreArchived('T-1'), { ok: true });
      assert.deepEqual(google.state.grid[1][4], NOTED);
      assert.deepEqual(await queue.restoreArchived('T-9'), { ok: true }, 'an ordinary restore again');
      assert.deepEqual(taskIds(), ['T-1', 'T-9']);
    });

    it('archives it with its own note once the setting was off', async () => {
      await polls(createQueue({ archiveBy: '' }), 1);
      await polls(createQueue(), 2);
      assert.deepEqual(taskIds(), []);
      assert.deepEqual(google.state.history.find(cells => cells[1] === 'T-9'), other);
    });

    it('restores it as it is when somebody put it back by hand', async () => {
      let there = google.state.grid.pop();
      google.state.history.push(there);
      assert.deepEqual(await queue.restoreArchived('T-9'), { ok: true });
      assert.deepEqual(google.state.grid[1], there);
      assert.deepEqual(await queue.restoreArchived('T-9'), {
        ok: false,
        reason: 'row_present',
      });
    });
  });

  describe('after a shift made a restore take another row that lives on', () => {
    let queue;
    let present = {
      ok: false,
      reason: 'row_present',
    };

    beforeEach(async () => {
      let other = row(9);
      other[4] = ruled('Other', { note: 'Another note' });
      other[11] = formula('=NOW()', '0');
      useSheet([row(1)], [HEADER, other]);
      queue = createQueue();
      await polls(queue, 2);
      google.state.beforeNextWrite = () => google.state.history.splice(1, 0, google.state.history.pop());
      await queue.restoreArchived('T-1');
      assert.deepEqual(taskIds(), ['T-9']);
    });

    it('leaves it on the task tab once it is reopened, also when it looks as before later', async () => {
      let before = google.state.grid[1];
      google.state.grid[1] = row(9, {
        ...OPEN,
        Claim: FOREIGN_CLAIM,
      });
      google.state.grid[1][3] = 'In progress';
      assert.deepEqual(await queue.restoreArchived('T-9'), present);
      google.state.grid[1] = before;
      assert.deepEqual(await queue.restoreArchived('T-9'), present, 'the mark is gone');
    });

    it('leaves it on the task tab after polls saw it changed or elsewhere in between', async () => {
      let state = fs.readFileSync(queueFile('-archive.json'), 'utf8');
      let before = google.state.grid[1];
      google.state.grid[1] = [...before.slice(0, 3), 'New', ...before.slice(4)];
      await polls(createQueue({ workerId: 'w2' }), 1);
      google.state.grid[1] = before;
      assert.deepEqual(await createQueue().restoreArchived('T-9'), present);

      fs.writeFileSync(queueFile('-archive.json'), state);
      google.state.history.push(google.state.grid.pop());
      await polls(createQueue(), 1);
      google.state.grid.push(google.state.history.pop());
      assert.deepEqual(await createQueue().restoreArchived('T-9'), present);
    });

    it('leaves it on the task tab when only a note changed', async () => {
      google.state.grid[1][4] = ruled('Other', { note: 'Newer note' });
      assert.deepEqual(await queue.restoreArchived('T-9'), present);
    });

    it('still takes it back after polls that saw it as it was', async () => {
      google.state.grid[1][11] = formula('=NOW()', '1');
      await polls(queue, 3);
      assert.deepEqual(await queue.restoreArchived('T-9'), { ok: true });
    });

    it('still takes it back after a poll that saw another column name', async () => {
      for (let column of [1, 4]) {
        let renamed = HEADER.map((name, index) => (index === column ? 'Renamed' : name));
        for (let tab of [google.state.grid, google.state.history]) tab[0] = renamed;
        await polls(queue, 1).catch(() => {});
        for (let tab of [google.state.grid, google.state.history]) tab[0] = HEADER;
      }
      assert.deepEqual(await queue.restoreArchived('T-9'), { ok: true });
    });

    it('does not take it back under other columns', async () => {
      google.state.grid[1][4] = 'In use again';
      for (let tab of [google.state.grid, google.state.history]) tab[0] = [...HEADER, 'More'];
      assert.deepEqual(await queue.restoreArchived('T-9'), {
        ok: false,
        reason: 'header_changed',
      });
      assert.deepEqual(taskIds(), ['T-9']);
    });

    it('archives it with the notes it has under other columns', async () => {
      let there = google.state.grid[1];
      for (let tab of [google.state.grid, google.state.history]) tab.forEach((cells, index) => { tab[index] = [index ? '' : 'More', ...cells]; });
      await polls(createQueue({ archiveBy: '' }), 1);
      await polls(createQueue(), 2);
      assert.deepEqual(google.state.history.find(cells => cells[2] === 'T-9')?.slice(1, 11), there.slice(0, 10));
    });

    it('archives it with the note that the owner wrote there since', async () => {
      google.state.grid[1][4] = ruled('Other', { note: 'Newer note' });
      await polls(createQueue({ archiveBy: '' }), 1);
      await polls(createQueue(), 2);
      assert.deepEqual(google.state.history.find(cells => cells[1] === 'T-9')[4], ruled('Other', { note: 'Newer note' }));
    });
  });

  describe('after a shift made an archiving take another row', () => {
    let queue;
    let file;
    let ownNote = () => google.state.grid.find(cells => cells[1] === 'T-2')?.[4];

    beforeEach(async () => {
      let intended = row(1);
      intended[4] = NOTED;
      let other = row(2, OPEN);
      other[4] = ruled('Other', { note: 'Another note' });
      useSheet([intended, other]);
      queue = createQueue();
      await polls(queue, 1);
      google.state.beforeNextWrite = () => google.state.grid.splice(1, 0, google.state.grid.pop());
      await polls(queue, 1);
      assert.deepEqual(historyIds(), ['T-2']);
      file = queueFile('-archive.json');
    });

    it('says when a restore takes the row back and what to do otherwise', () => {
      assert.match(alerts.at(-1).message, /only while it is unchanged\. If it answers row_present, move the row by hand/);
      assert.match(alerts.at(-1).message, /header_changed means that the columns differ/);
    });

    it('brings it back with its own note although a text was changed there', async () => {
      google.state.history[1][5] = 'Edited there';
      await polls(queue, 1);
      assert.deepEqual(await queue.restoreArchived('T-2'), { ok: true });
      assert.deepEqual(ownNote(), ruled('Other', { note: 'Another note' }));
      assert.equal(google.state.grid.find(cells => cells[1] === 'T-2')[5], 'Edited there');
    });

    for (let column of [1, 11]) {
      it(`keeps its own note while the column ${HEADER[column]} has another name for one poll`, async () => {
        let renamed = HEADER.map((name, index) => (index === column ? 'Renamed' : name));
        for (let tab of [google.state.grid, google.state.history]) tab[0] = renamed;
        await polls(queue, 1).catch(() => {});
        assert.equal((await queue.restoreArchived('T-2')).ok, false);
        for (let tab of [google.state.grid, google.state.history]) tab[0] = HEADER;
        assert.deepEqual(await queue.restoreArchived('T-2'), { ok: true });
        assert.deepEqual(ownNote(), ruled('Other', { note: 'Another note' }));
      });
    }

    it('keeps its own note while the history tab cannot be read', async () => {
      let { history } = google.state;
      google.state.history = null;
      await polls(queue, 1);
      google.state.history = history;
      assert.ok(!reasons().includes('archive_failed'));
      assert.deepEqual(await queue.restoreArchived('T-2'), { ok: true });
      assert.deepEqual(ownNote(), ruled('Other', { note: 'Another note' }));
    });

    it('ignores a damaged mark', async () => {
      let state = JSON.parse(fs.readFileSync(file, 'utf8'));
      state.strayed['T-2'] = null;
      fs.writeFileSync(file, JSON.stringify(state));
      await polls(createQueue(), 1);
      assert.ok(!reasons().includes('archive_failed'));
      assert.deepEqual(await createQueue().restoreArchived('T-2'), { ok: true });
    });
  });

  it('does not bring back a note that the owner deleted after a wrong move', async () => {
    let other = row(2, OPEN);
    other[4] = NOTED;
    useSheet([row(1), other]);
    let queue = createQueue();
    await polls(queue, 1);
    google.state.beforeNextWrite = () => google.state.grid.splice(1, 0, google.state.grid.pop());
    await polls(queue, 1);
    assert.deepEqual(historyIds(), ['T-2']);
    google.state.history.pop();
    google.state.grid.push(row(2));
    await polls(createQueue({ archiveBy: '' }), 1);
    await polls(createQueue(), 4);
    assert.deepEqual(historyIds(), ['T-1', 'T-2']);
    assert.equal(google.state.history[2][4], 'Work 2');
  });

  it('takes no row formulas that show nothing for an array', async () => {
    let header = ['Task #', 'Task ID', 'Agent ID', 'Status', 'Bar', 'Task', 'Progress', 'Activity', 'Duration', 'Finished',
      'Notification', 'Claim', 'Input'];
    let line = (at, number, status = 'Done') => {
      let done = number && status === 'Done';
      return [
        number ? `#${number}` : '', number ? `T-${number}` : '', number ? 'w1' : '', number ? status : '',
        formula(`=IF(G${at}="","",SPARKLINE(G${at},{"charttype","bar";"max",1;"color1","#D1EFD6"}))`, ''),
        number ? `Work ${number}` : '', done ? '100%' : '',
        formula(`=IF(J${at}="","",TEXT(J${at},"d mmm"))`, ''),
        formula(`=IF(J${at}="","",J${at}-$J${at})`, ''),
        done ? '2026-06-30 10:00' : '', '', '', '',
      ];
    };
    useSheet([]);
    google.state.grid = [
      header,
      ...[2, 3, 4, 5].map(at => line(at, at - 1, 'Paused')),
      line(6, 5),
      line(7, 6, 'Paused'),
      ...Array.from({ length: 900 }, (_, index) => line(index + 8, null)),
    ];
    google.state.history = [
      header,
      line(2, 20),
      line(3, 21),
    ];
    let queue = createQueue();
    await polls(queue, 2);
    assert.deepEqual(historyIds(), ['T-5', 'T-20', 'T-21']);
    assert.deepEqual(google.state.history[1], line(2, 5));
    assert.deepEqual(await queue.restoreArchived('T-5'), { ok: true });
    assert.deepEqual(google.state.grid[5], line(6, 5));
    assert.equal(google.state.grid.length, 907);
    assert.deepEqual(alerts, []);
  });

  for (let columnCounts of [{ grid: 14, history: 13 }, { grid: 13, history: 14 }, { grid: 12, history: 40 }]) {
    it(`moves a row both ways between tabs with ${columnCounts.grid} and ${columnCounts.history} columns`, async () => {
      useSheet([row(1)]);
      google.state.columnCounts = columnCounts;
      let queue = createQueue();
      await polls(queue, 2);
      assert.deepEqual(historyIds(), ['T-1']);
      assert.deepEqual(await queue.restoreArchived('T-1'), { ok: true });
      assert.deepEqual(google.state.grid[1], row(1));
      assert.deepEqual(alerts, []);
    });
  }

  it('leaves a row that an archiving moved by mistake where somebody put it back by hand', async () => {
    useSheet([
      row(1),
      row(2, OPEN),
    ]);
    let queue = createQueue();
    await polls(queue, 1);
    google.state.beforeNextWrite = () => google.state.grid.splice(1, 0, google.state.grid.pop());
    await polls(queue, 1);
    google.state.grid.push(google.state.history.pop());
    assert.deepEqual(await queue.restoreArchived('T-2'), {
      ok: false,
      reason: 'row_present',
    });
  });

  it('restores none of two equal rows without an ID or number', async () => {
    let twin = row(1, {
      'Task ID': '',
      'Task #': '',
    });
    useSheet([row(1)], [HEADER, twin, twin]);
    let name = rowName(HEADER, {
      row: 2,
      cells: twin,
      stored: twin.map(() => ({})),
    }, {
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
    'an array runs down beside a formula column': () => useSheet([row(1)], [
      HEADER,
      ...[2, 3, 4].map(number => {
        let cells = row(number, { Related: formula(`=D${number}`, 'Done') });
        cells[11] = number === 2 ? formula('={1;2;3}', '1') : filledByFormula(String(number - 1));
        return cells;
      }),
    ]),
    'an array with an empty cell runs down beside a formula column': () => useSheet([row(1)], [
      HEADER,
      ...[2, 3, 4].map(number => {
        let cells = row(number, { Related: formula(`=D${number}`, 'Done') });
        cells[11] = [formula('=FILTER(D2:D4,TRUE)', '1'), '', filledByFormula('3')][number - 2];
        return cells;
      }),
    ]),
    ...Object.fromEntries(['={1;"";3;"";5}', '=VSTACK(D2:D4)', '=TRANSPOSE(A2:C2)'].map(text => [
      `the array ${text} starts with a gap beside a formula column`,
      () => useSheet([row(1)], [
        HEADER,
        ...[2, 3, 4].map(number => {
          let cells = row(number, { Related: formula(`=D${number}`, 'Done') });
          cells[11] = [formula(text, '1'), '', filledByFormula('3')][number - 2];
          return cells;
        }),
      ]),
    ])),
    'an open row has a note beside the header': () => useSheet([row(1), [...row(2, OPEN), ruled('', { note: 'beside' })]]),
    'an array formula stands below the tasks': () => useSheet([
      row(1),
      row(5, OPEN),
      [formula('=UNIQUE(B2:B9)', 'x')],
      [filledByFormula('y')],
    ]),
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
          if (!google.state.writes.length) google.state.grid[1][3] = 'Draft';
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

  // The REST transport with a hook on its reads: `after` runs once a read of whole tabs has its answer.
  function hooked({ before = () => {}, after = () => {} }) {
    let rest = createRestSheetsTransport({
      spreadsheetId: 'test-spreadsheet',
      getAccessToken: async () => 'token',
      fetch: google.fetch,
    });
    return {
      async readRanges(...args) {
        before();
        return rest.readRanges(...args);
      },
      async readSheets(ranges, fields) {
        before();
        let answer = await rest.readSheets(ranges, fields);
        if (ranges.length > 1) after();
        return answer;
      },
    };
  }

  function once(edit) {
    let done = false;
    return () => {
      if (!done) edit();
      done = true;
    };
  }

  it('compares the formula of a cell whose shown value changes by itself', async () => {
    let cells = row(1);
    cells[11] = formula('=NOW()', '0');
    useSheet([
      cells,
      row(2, OPEN),
    ]);
    let ticks = 0;
    let transport = hooked({
      before() {
        ticks += 1;
        for (let tab of [google.state.grid, google.state.history]) {
          for (let line of tab) if (line[11]?.formula) line[11] = formula('=NOW()', String(ticks));
        }
      },
    });
    let queue = createQueue({ transport });
    await polls(queue, 2);
    assert.deepEqual(historyIds(), ['T-1']);
    assert.deepEqual(await queue.restoreArchived('T-1'), { ok: true });
    await polls(queue, 4);
    assert.deepEqual(taskIds(), ['T-1', 'T-2'], 'a tick is no change');
    assert.match(queue.archiveStatus().held[0].reason, /brought back/);
    google.state.grid[1][4] = 'Changed';
    await polls(queue, 2);
    assert.deepEqual(historyIds(), ['T-1']);
    assert.deepEqual(alerts, []);
  });

  it('is not held up by array functions that fill no column', async () => {
    let own = row(1);
    own[11] = formula('=COUNTA(FILTER(A2:C2,A2:C2<>""))', '3');
    let sums = row(2, OPEN);
    sums[11] = formula('=ARRAYFORMULA(SUM(A3:C3))', '1');
    let splits = [4, 5].map(at => {
      let cells = row(at - 1, OPEN);
      cells[9] = formula(`=SORT(A${at}:B${at})`, 'a');
      cells[10] = filledByFormula('b');
      return cells;
    });
    useSheet([
      own,
      sums,
      ...splits,
    ]);
    await polls(createQueue(), 2);
    assert.deepEqual(historyIds(), ['T-1']);
    assert.deepEqual(alerts, []);
  });

  it('keeps a note that is written while the row is restored', async () => {
    useSheet([row(1)]);
    await polls(createQueue(), 2);
    let edit = once(() => { google.state.history[1][4] = ruled('Work 1', { note: 'just now' }); });
    let queue = createQueue({ transport: hooked({ after: edit }) });
    assert.deepEqual(await queue.restoreArchived('T-1'), { ok: true });
    assert.deepEqual(google.state.grid[1][4], ruled('Work 1', { note: 'just now' }));
  });

  it('moves nothing when a text or a note beside the header comes in after the read', async () => {
    for (let beside of ['beside', ruled('', { note: 'beside' })]) {
      useSheet([row(1)]);
      await polls(createQueue(), 2);
      let edit = once(() => google.state.history[1].push(beside));
      let { ok, reason, message } = await createQueue({ transport: hooked({ after: edit }) }).restoreArchived('T-1');
      assert.deepEqual([ok, reason], [false, 'blocked']);
      assert.match(message, /beside the header columns/);
      assert.deepEqual(google.state.history[1].at(-1), beside);
      fs.rmSync(path.join(dir, 'queue'), { recursive: true });
    }
  });

  it('keeps and reports a text that is written beside the header right before the move, both ways', async () => {
    useSheet([row(1)]);
    let queue = createQueue();
    await polls(queue, 1);
    google.state.beforeNextWrite = () => google.state.grid[1].push('beside');
    await polls(queue, 1);
    assert.equal(google.state.history[1][12], 'beside');
    assert.deepEqual(reasons(), ['archive_stopped']);
    assert.match(alerts[0].message, /beside its header columns/);
    assert.equal((await queue.restoreArchived('T-1')).reason, 'blocked');

    google.state.history[1].pop();
    google.state.beforeNextWrite = () => google.state.history[1].push('again');
    assert.equal((await queue.restoreArchived('T-1')).reason, 'restored_row_differs');
    assert.equal(google.state.grid[1][12], 'again');
  });

  it('gives up a restore while the row keeps changing', async () => {
    useSheet([row(1)]);
    await polls(createQueue(), 2);
    let count = 0;
    let queue = createQueue({
      transport: hooked({
        after() {
          count += 1;
          google.state.history[1][5] = `Edit ${count}`;
        },
      }),
    });
    let { ok, reason, message } = await queue.restoreArchived('T-1');
    assert.deepEqual([ok, reason, count], [false, 'blocked', 3]);
    assert.match(message, /changed while it was read/);
    assert.deepEqual(historyIds(), ['T-1']);
  });

  it('finds the row again when the tab shifts after the read, both ways', async () => {
    useSheet([
      row(1),
      row(3, OPEN),
    ]);
    let shift = once(() => google.state.grid.splice(1, 0, row(2, OPEN)));
    let queue = createQueue({ transport: hooked({ after: () => google.state.writes.length || seenTwice() }) });
    let reads = 0;
    let seenTwice = () => {
      reads += 1;
      if (reads === 2) shift();
    };
    await polls(queue, 2);
    assert.deepEqual(historyIds(), [], 'nothing moved after the shift');
    await polls(queue, 1);
    assert.deepEqual(historyIds(), ['T-1']);

    let moved = once(() => google.state.history.splice(1, 0, row(9)));
    queue = createQueue({ transport: hooked({ after: moved }) });
    assert.deepEqual(await queue.restoreArchived('T-1'), { ok: true });
    assert.deepEqual(historyIds(), ['T-9']);
    assert.deepEqual(taskIds().sort(), ['T-1', 'T-2', 'T-3']);
    assert.deepEqual(alerts, []);
  });

  it('names a row it does not know that got to the history tab when Google gave no answer', async () => {
    let nameless = row(3, {
      ...OPEN,
      'Task ID': '',
      'Task #': '',
    });
    useSheet([
      row(1),
      nameless,
    ]);
    let queue = createQueue();
    await polls(queue, 1);
    google.state.beforeNextWrite = () => google.state.grid.splice(1, 0, google.state.grid.pop());
    google.state.failNextWrite = 'after';
    await polls(queue, 1);
    google.state.history[1][4] = 'Edited since';
    await polls(queue, 1);
    assert.equal(reasons().at(-1), 'archive_stopped');
    let [, name] = alerts.at(-1).message.match(/(row:[0-9a-f]+) is new on the history tab/);
    assert.deepEqual(await queue.restoreArchived(name), { ok: true });
    assert.equal(google.state.history.length, 1);
  });

  it('does not take a row that a person removed meanwhile for its own mistake', async () => {
    useSheet([
      row(1),
      row(2, OPEN),
    ]);
    let queue = createQueue();
    await polls(queue, 1);
    google.state.failNextWrite = 'after';
    await polls(queue, 1);
    google.state.grid.pop();
    await polls(queue, 1);
    assert.equal(queue.archiveStatus().stopped, null);
    assert.deepEqual(reasons(), ['archive_failed']);
  });

  it('keeps only the moved row in the backup once the move is compared', async () => {
    useSheet([
      row(1),
      row(2, OPEN),
    ]);
    let queue = createQueue();
    await polls(queue, 1);
    google.state.failNextWrite = 'after';
    await polls(queue, 1);
    let saved = () => JSON.parse(fs.readFileSync(path.join(queueFile('-backup'), backups()[0]), 'utf8')).rows.map(item => item.name);
    assert.deepEqual(saved(), ['T-1', 'T-2']);
    await polls(queue, 1);
    assert.deepEqual(saved(), ['T-1']);
  });

  it('keeps every saved row when the move went wrong', async () => {
    useSheet([
      row(1),
      row(2, OPEN),
    ]);
    let queue = createQueue();
    await polls(queue, 1);
    google.state.beforeNextWrite = () => google.state.grid.splice(1, 0, google.state.grid.pop());
    await polls(queue, 1);
    let { rows } = JSON.parse(fs.readFileSync(path.join(queueFile('-backup'), backups()[0]), 'utf8'));
    assert.deepEqual(rows.map(item => item.name), ['T-1', 'T-2']);
  });

  it('moves only what the poll has judged', async () => {
    useSheet([row(1)]);
    let show = status => () => { google.state.grid[1][3] = status; };
    let { readRanges } = hooked({ before: show('Done') });
    let { readSheets } = hooked({ before: show('Paused') });
    await polls(createQueue({
      transport: {
        readRanges,
        readSheets,
      },
    }), 3);
    assert.deepEqual(google.state.writes, []);
    assert.deepEqual(historyIds(), []);
  });

  it('starts the two polls again after a row was held in between', async () => {
    useSheet([row(1)]);
    let queue = createQueue();
    await polls(queue, 1);
    cards['T-1'] = { sessionId: 'open-card' };
    await polls(queue, 1);
    delete cards['T-1'];
    await polls(queue, 1);
    assert.deepEqual(historyIds(), []);
    await polls(queue, 1);
    assert.deepEqual(historyIds(), ['T-1']);
  });

  describe('beside the row check and the artifacts column', () => {
    let links;

    beforeEach(() => {
      links = {
        'T-1': 'https://preview.example.test/one',
        'T-2': 'https://preview.example.test/two',
      };
    });

    let lineOf = link => `Page (preview): ${link}`;

    function withArtifacts(options = {}) {
      return createQueue({
        artifacts: { column: 'Extra' },
        dispatcher: {
          artifactLookup: () => task => (links[task.taskId] ? [
            {
              kind: 'preview',
              label: 'Page',
              link: links[task.taskId],
              at: 1,
            },
          ] : []),
        },
        ...options,
      });
    }

    async function slowPolls(queue, count) {
      for (let index = 0; index < count; index += 1) {
        clock += 40_000;
        await polls(queue, 1);
      }
    }

    it('raises no lost or double row for a move, a missing answer or a restore', async () => {
      useSheet([
        row(1),
        row(2),
        row(3, OPEN),
      ], [
        HEADER,
        row(9),
      ]);
      let queue = createQueue();
      await slowPolls(queue, 1);
      google.state.failNextWrite = 'after';
      await slowPolls(queue, 5);
      assert.deepEqual(historyIds(), ['T-1', 'T-2', 'T-9']);
      assert.deepEqual(await queue.restoreArchived('T-1'), { ok: true });
      await slowPolls(queue, 3);
      assert.deepEqual(reasons(), ['archive_failed']);
    });

    it('raises none for a poll that still sees the row of an open move on both tabs', async () => {
      useSheet([
        row(1),
        row(3, OPEN),
      ]);
      await slowPolls(createQueue(), 1);
      google.state.failNextWrite = 'after';
      await slowPolls(createQueue(), 1);
      google.state.grid.splice(1, 0, row(1));
      let { readRanges } = hooked({});
      let queue = createQueue({
        transport: {
          async readRanges(...args) {
            let answer = await readRanges(...args);
            if (taskIds().includes('T-1')) google.state.grid.splice(1, 1);
            return answer;
          },
        },
      });
      await slowPolls(queue, 4);
      assert.deepEqual(reasons(), ['archive_failed']);
      assert.deepEqual(historyIds(), ['T-1']);
    });

    it('moves the artifacts text with its row, and still knows it there and back', async () => {
      useSheet([
        row(1),
        row(2, OPEN),
      ]);
      let queue = withArtifacts();
      await slowPolls(queue, 3);
      assert.deepEqual(historyIds(), ['T-1']);
      assert.equal(google.state.history[1][11], lineOf(links['T-1']));
      assert.equal(google.state.grid[1][11], lineOf(links['T-2']));

      links['T-1'] = 'https://preview.example.test/newer';
      await slowPolls(queue, 2);
      assert.equal(google.state.history[1][11], lineOf(links['T-1']));

      assert.deepEqual(await queue.restoreArchived('T-1'), { ok: true });
      links['T-1'] = 'https://preview.example.test/newest';
      await slowPolls(queue, 3);
      assert.deepEqual(taskIds(), ['T-1', 'T-2'], 'the own text is no change of the row');
      assert.equal(google.state.grid[1][11], lineOf(links['T-1']));
      assert.deepEqual(alerts, []);
    });

    it('moves and restores nothing while a write of the column is not confirmed', async () => {
      useSheet([
        row(1),
        row(2, OPEN),
      ]);
      let queue = withArtifacts();
      await slowPolls(queue, 1);
      let other = withArtifacts();
      links['T-2'] = 'https://preview.example.test/changed';
      google.state.failNextWrite = 'after';
      await slowPolls(queue, 1);
      assert.deepEqual(historyIds(), []);
      for (let each of [queue, other]) assert.deepEqual(await each.restoreArchived('T-1'), {
        ok: false,
        reason: 'write_unsettled',
      });
      await slowPolls(queue, 1);
      assert.deepEqual(historyIds(), ['T-1']);
      assert.deepEqual(reasons(), ['write_unconfirmed']);
      assert.equal(google.state.grid[1][11], lineOf(links['T-2']));
    });
  });
  describe('acceptance before archiving', () => {
    let finishedNew = () => row(1, {
      Status: 'New',
      Progress: '',
      Finished: '',
      Claim: '',
      Notification: '',
    }, REVIEW_HEADER);
    let reviewQueue = () => createQueue({
      review: true,
      dispatcher: {
        status: async () => 'done',
      },
    });
    let setCell = (name, value) => {
      google.state.grid[1][REVIEW_HEADER.indexOf(name)] = value;
    };
    let taskRow = () => google.records()[0];
    let historyRows = () => google.state.history.slice(1).map(cells => Object.fromEntries(REVIEW_HEADER.map((name, index) => [
      name,
      cells[index]?.value ?? cells[index],
    ])));
    let failWrite = { status: 500, stored: false };
    let refusedWrite = { status: 400, stored: false };

    beforeEach(() => {
      useSheet([finishedNew()], [REVIEW_HEADER], REVIEW_HEADER);
    });

    it('shows Ready for Review, then the owner Done with its text on the task tab, then moves the row to history', async () => {
      let queue = reviewQueue();
      await polls(queue, 2);
      assert.equal(taskRow().Status, 'Ready for Review');
      assert.equal(taskRow().Stage, 'Waiting for owner review');
      let finished = taskRow().Finished;
      let finishedCell = google.state.grid[1][REVIEW_HEADER.indexOf('Finished')];
      assert.ok(finished, 'the finish date is set at the end of the work');
      assert.deepEqual(historyIds(), [], 'a Ready for Review row is not archived');
      setCell('Status', 'Done');
      await polls(queue, 1);
      assert.equal(taskRow().Stage, 'Done');
      assert.match(taskRow().Notification, /^Done by /);
      assert.equal(taskRow().Finished, finished);
      assert.deepEqual(taskIds(), ['T-1'], 'the poll that shows the acceptance does not move the row');
      await polls(queue, 3);
      assert.deepEqual(taskIds(), []);
      assert.deepEqual(historyIds(), ['T-1']);
      let [moved] = historyRows();
      assert.equal(moved.Stage, 'Done');
      assert.match(moved.Notification, /^Done by /);
      let movedCell = google.state.history[1][REVIEW_HEADER.indexOf('Finished')];
      assert.deepEqual(movedCell?.value ?? movedCell, finishedCell?.value ?? finishedCell, 'the finish date is unchanged on the history tab');
    });

    it('keeps an accepted row on the task tab while its display write fails, and moves it after a poll shows it', async () => {
      let queue = reviewQueue();
      await polls(queue, 2);
      setCell('Status', 'Done');
      google.state.failNextWrite = failWrite;
      await polls(queue, 1);
      assert.equal(taskRow().Stage, 'Waiting for owner review');
      assert.deepEqual(taskIds(), ['T-1'], 'an unconfirmed write keeps the row on the task tab');
      for (let refusals = 0; refusals < 3; refusals += 1) {
        google.state.failNextWrite = refusedWrite;
        await polls(queue, 1);
        assert.equal(taskRow().Stage, 'Waiting for owner review');
        assert.deepEqual(taskIds(), ['T-1'], 'a refused write keeps the row on the task tab, with no write left open');
      }
      await polls(queue, 1);
      assert.equal(taskRow().Stage, 'Done', 'the next poll that writes shows the acceptance');
      assert.deepEqual(taskIds(), ['T-1']);
      await polls(queue, 3);
      assert.deepEqual(historyIds(), ['T-1']);
      assert.equal(historyRows()[0].Stage, 'Done');
    });

    it('never archives a Ready for Review row, however many polls see it unchanged', async () => {
      let queue = reviewQueue();
      await polls(queue, 2);
      await polls(queue, 6);
      assert.equal(taskRow().Status, 'Ready for Review');
      assert.deepEqual(taskIds(), ['T-1']);
      assert.deepEqual(historyIds(), []);
    });
  });

});

describe('formulas of a row that moves', () => {
  it('name a row without an ID by the formula, wherever it stands and whatever it shows', () => {
    let nameAt = (at, shown) => rowName(['Task ID', 'Extra'], {
      row: at,
      cells: ['', shown],
      stored: [
        {},
        {
          formattedValue: shown,
          userEnteredValue: { formulaValue: `=D${at}&NOW()` },
        },
      ],
    }, {
      id: 'Task ID',
      number: 'Task #',
    });
    assert.match(nameAt(5, 'a'), /^row:/);
    assert.equal(nameAt(5, 'a'), nameAt(12, 'b'));
  });

  function problem(text) {
    return rowProblem({
      row: 5,
      cells: ['x'],
      stored: [
        {
          formattedValue: 'x',
          userEnteredValue: { formulaValue: text },
        },
      ],
    }, 1);
  }

  it('may read its own row, the header and fixed places of another tab', () => {
    for (let text of [
      '=D5&" ok"',
      '=$D5+LOG10(G5)',
      '=D$1&" "&D5',
      '="row 7:7, B:B and C9"&D5',
      '=VLOOKUP(D5,Settings!$A:$B,2,FALSE)',
      '=VLOOKUP(D5,\'Main settings\'!$A$2:$B$9,2,FALSE)',
      '=NOW()',
    ]) assert.equal(problem(text), null, text);
  });

  it('may not read whole rows, columns or other rows', () => {
    for (let text of [
      '=COUNTA(5:5)',
      '=COUNTA($5:$5)',
      '=COUNTA(Settings!5:5)',
      '=COUNTIF(B:B,B5)',
      '=SUM(G5:G)',
      '=G4+1',
      '=SUM(G5:G6)',
      '=$D$5',
      '=D$9',
      '=Settings!B5',
    ]) assert.match(problem(text) ?? '', /reads other rows/, text);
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
      'Finished': '2026-06-30 10:00',
      'Progress': '100%',
    },
  };

  function reason({
    entry, openWrite, dispatcher = {}, claim = null, status = task.status,
    statusEvents = { done: ['done'], cancel: [] }, assignedHere = () => true,
  } = {}) {
    let finishedRows = createArchiveRules({
      fields: { claim: 'Claim', finishedAt: 'Finished', progress: 'Progress' },
      numberField: 'Task #',
      questionFields: ['Input'],
      notifications: {
        waiting: 'Waiting: {reason}',
        decision: 'Needs decision: {reason}',
      },
      statusEvents,
      assignedHere,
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
    return finishedRows([{ ...task, status, claim }])[0].reason;
  }

  let located = (card, rests) => ({
    locate: () => ({
      card,
      problem: null,
    }),
    ...(rests === undefined ? {} : { rests: () => rests }),
  });

  it('holds a finished row until the owner\'s acceptance is shown, only when this queue can show it', () => {
    let waiting = { state: 'done', shown: { stage: 'Waiting for owner review' } };
    assert.match(reason({ entry: waiting, status: 'Done' }), /acceptance is not shown/);
    assert.equal(reason({ entry: { ...waiting, shown: { stage: 'Done' } }, status: 'Done' }), null);
    assert.equal(reason({ entry: { ...waiting, state: 'running' }, status: 'Done' }), 'this queue still works on it');
    assert.equal(reason({ entry: waiting, status: 'Done', statusEvents: { done: ['finished'], cancel: [] } }), null);
    assert.equal(reason({ entry: waiting, status: 'Done', assignedHere: () => false }), null);
  });

  it('is the work, a result or a write of this queue that is not over', () => {
    assert.equal(reason(), null, 'the last run has read the question');
    assert.match(reason({ entry: { fingerprint: 'older' } }), /question/);
    for (let state of ['claiming', 'claimed', 'running']) assert.match(reason({ entry: { state } }), /still works/);
    assert.match(reason({ entry: { delivery: {} } }), /not confirmed/);
    assert.match(reason({ openWrite: {} }), /not confirmed/);
  });

  it('is a claim, but not a sentence that looks like one', () => {
    let held = text => {
      task.fields.Note = text;
      try {
        return reason();
      } finally {
        delete task.fields.Note;
      }
    };
    assert.equal(held('Blocked by issue #123 until Friday'), null);
    assert.equal(held('Ask team@example #12 until 5 May'), null);
    assert.equal(held(`${FOREIGN_CLAIM}\nWaiting`), '"Note" holds a claim');
    assert.equal(reason({ claim: { owner: 'w9@other' } }), '"Claim" holds a claim', 'as the source read it');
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
