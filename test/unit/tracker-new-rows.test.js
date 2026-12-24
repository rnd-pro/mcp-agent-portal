import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWorkspaceService } from '../../src/node/google-workspace/workspace-service.js';
import { createServiceRegistry } from '../../src/node/plugins/plugin-services.js';
import '../../src/node/tracker-queue/google-sheets-source.js';
import { createTaskSource } from '../../src/node/tracker-queue/task-sources.js';
import { createFakeGoogle, createMemorySecrets, formula, ruled, signInFake } from './fixtures/fake-google-sheets.js';

const SPREADSHEET_ID = 'test-spreadsheet';
const SHEET = 'Agent tasks';
const HEADER = ['Task #', 'Task ID', 'Agent ID', 'Status', 'Task', 'Details', 'Claim', 'Session', 'Started', 'Finished', 'Notification', 'Output', 'Stage'];
const FORMATS = {
  Started: 'datetime',
  Finished: 'datetime',
};

function rowOf(values) {
  return HEADER.map(name => values[name] ?? '');
}

describe('new tracker rows', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-new-rows-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  function setup({ grid, history, formats = FORMATS, settings = {} }) {
    let google = createFakeGoogle({
      spreadsheetId: SPREADSHEET_ID,
      sheet: SHEET,
      grid,
      history,
      formats,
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
      ...settings,
    }, {
      services,
    });
    return {
      google,
      source,
    };
  }

  const patch = {
    'Task ID': 'T-NEW',
    'Agent ID': 'worker-1',
    'Task': 'Fresh task',
  };

  it('takes the next number after the highest Task # on both tabs, read with or without #', async () => {
    let { google, source } = setup({
      grid: [HEADER, rowOf({ 'Task #': '5', 'Task ID': 'T-5' })],
      history: [HEADER, rowOf({ 'Task #': '#127', 'Task ID': 'T-127' })],
    });
    let result = await source.appendRow(patch, 'Task ID', 'Task #');
    assert.equal(result.rowKey, '3');
    assert.equal(result.created, true);
    let stored = google.state.grid[2][0];
    assert.equal(Number(stored), 128);
    assert.equal(typeof stored === 'number' || /^\d+$/.test(String(stored)), true);
  });

  it('uses the working tab alone when the history tab does not exist', async () => {
    let { google, source } = setup({
      grid: [HEADER, rowOf({ 'Task #': '5', 'Task ID': 'T-5' })],
    });
    await source.appendRow(patch, 'Task ID', 'Task #');
    assert.equal(Number(google.state.grid[2][0]), 6);
  });

  for (let historySheet of [
    '',
    null,
  ]) it(`numbers a row from the working tab alone when historySheet is ${JSON.stringify(historySheet)}`, async () => {
    let { google, source } = setup({
      grid: [HEADER, rowOf({ 'Task #': '5', 'Task ID': 'T-5' })],
      history: [HEADER, rowOf({ 'Task #': '127', 'Task ID': 'T-127' })],
      settings: {
        historySheet,
      },
    });
    await source.appendRow(patch, 'Task ID', 'Task #');
    assert.equal(google.state.grid[2][0], 6);
  });

  it('counts a Task # that the sheet shows with a thousands separator', async () => {
    let { google, source } = setup({
      grid: [HEADER, rowOf({ 'Task #': 1250, 'Task ID': 'T-1250' })],
      history: [HEADER, rowOf({ 'Task #': 999, 'Task ID': 'T-999' })],
      formats: {
        'Task #': 'grouped',
      },
    });
    assert.equal((await source.listRows())[0].fields['Task #'], '1,250');
    await source.appendRow(patch, 'Task ID', 'Task #');
    assert.equal(google.state.grid[2][0], 1251);
  });

  it('adds no row when the history tab exists but cannot be read', async () => {
    let { google, source } = setup({
      grid: [HEADER, rowOf({ 'Task #': '5', 'Task ID': 'T-5' })],
      history: [HEADER, rowOf({ 'Task #': '#127', 'Task ID': 'T-127' })],
    });
    google.state.historyFails = true;
    await assert.rejects(source.appendRow(patch, 'Task ID', 'Task #'));
    assert.deepEqual(google.state.writes, []);
    assert.equal(google.state.grid.length, 2);
  });

  it('gives two rows appended one after another different numbers', async () => {
    let { google, source } = setup({
      grid: [HEADER, rowOf({ 'Task #': '5', 'Task ID': 'T-5' })],
    });
    await source.appendRow({ ...patch, 'Task ID': 'T-A' }, 'Task ID', 'Task #');
    await source.appendRow({ ...patch, 'Task ID': 'T-B' }, 'Task ID', 'Task #');
    assert.deepEqual([Number(google.state.grid[2][0]), Number(google.state.grid[3][0])], [6, 7]);
  });

  it('adds the row without a number on a sheet that has no Task # column', async () => {
    let { google, source } = setup({
      grid: [HEADER.slice(1), rowOf({ 'Task ID': 'T-5' }).slice(1)],
    });
    let result = await source.appendRow(patch, 'Task ID', 'Task #');
    assert.equal(result.rowKey, '3');
    assert.equal(result.created, true);
    assert.equal(google.state.grid[2][HEADER.indexOf('Task ID') - 1], 'T-NEW');
  });

  it('keeps a Task # the patch names and gives a timed cell without a format its number format', async () => {
    let { google, source } = setup({
      grid: [HEADER, rowOf({ 'Task #': '5', 'Task ID': 'T-5' })],
    });
    await source.appendRow({
      ...patch,
      'Task #': 42,
      Started: {
        type: 'time',
        epochMs: Date.UTC(2026, 11, 24, 10, 0),
      },
    }, 'Task ID', 'Task #');
    assert.equal(Number(google.state.grid[2][0]), 42);
    assert.equal(google.state.grid[2][8].format?.numberFormat?.type, 'DATE_TIME');
  });

  describe('a new row takes what it lacks from the task rows above', () => {
    const DATETIME = {
      numberFormat: {
        type: 'DATE_TIME',
        pattern: 'yyyy-mm-dd hh:mm',
      },
    };
    const PERCENT = {
      numberFormat: {
        type: 'PERCENT',
        pattern: '0%',
      },
    };
    const CHOICES = {
      condition: {
        type: 'ONE_OF_LIST',
        values: [{ userEnteredValue: 'New' }, { userEnteredValue: 'Done' }],
      },
    };
    const COLUMN = Object.fromEntries(HEADER.map((name, index) => [name, index]));

    function complete(id, row) {
      return rowOf({
        'Task #': 1,
        'Task ID': id,
        'Status': ruled('New', { validation: CHOICES }),
        'Started': ruled(46380.5, { format: DATETIME }),
        'Output': formula(`=B${row}`, id),
      });
    }

    it('gives a bare free row the format, the choice list and the shifted formula of the task row above', async () => {
      let { google, source } = setup({
        grid: [HEADER, complete('T-1', 2)],
      });
      let result = await source.appendRow(patch, 'Task ID', 'Task #');
      assert.equal(result.created, true);
      let added = google.state.grid[2];
      assert.deepEqual(added[COLUMN.Status].validation, CHOICES);
      assert.deepEqual(added[COLUMN.Started].format, DATETIME);
      assert.equal(added[COLUMN.Output].formula, '=B3', 'the relative reference moves to the new row');
      assert.equal(typeof added[COLUMN['Task #']], 'number', 'the Task # is numeric');
      assert.equal(added[COLUMN['Task #']], 2);
    });

    it('takes a missing part from an older task row when the nearest one above lacks it', async () => {
      let { google, source } = setup({
        grid: [
          HEADER,
          complete('T-1', 2),
          rowOf({
            'Task #': 2,
            'Task ID': 'T-2',
            'Status': ruled('New', { validation: CHOICES }),
          }),
        ],
      });
      await source.appendRow(patch, 'Task ID', 'Task #');
      let added = google.state.grid[3];
      assert.deepEqual(added[COLUMN.Started].format, DATETIME, 'from T-1, which holds it');
      assert.deepEqual(added[COLUMN.Status].validation, CHOICES);
      assert.equal(added[COLUMN.Output].formula, '=B4');
    });

    it('keeps the own part of a partly prepared free row and fills the missing parts', async () => {
      let { google, source } = setup({
        grid: [
          HEADER,
          complete('T-1', 2),
          rowOf({
            'Started': ruled('', { format: PERCENT }),
          }),
        ],
      });
      await source.appendRow(patch, 'Task ID', 'Task #');
      let added = google.state.grid[2];
      assert.deepEqual(added[COLUMN.Started].format, PERCENT, 'the free row keeps its own format');
      assert.equal(added[COLUMN.Output].formula, '=B3', 'the missing formula comes from the task row above');
    });

    it('merges the number format of the task row above into a free cell that has only other formatting', async () => {
      let WRAP = { wrapStrategy: 'WRAP' };
      let { google, source } = setup({
        grid: [
          HEADER,
          rowOf({
            'Task #': 1,
            'Task ID': 'T-1',
            'Started': ruled('', { format: { ...WRAP, numberFormat: DATETIME.numberFormat } }),
          }),
          rowOf({
            'Started': ruled('', { format: WRAP }),
          }),
        ],
      });
      await source.appendRow(patch, 'Task ID', 'Task #');
      let started = google.state.grid[2][COLUMN.Started].format;
      assert.deepEqual(started, { wrapStrategy: 'WRAP', numberFormat: DATETIME.numberFormat });
    });

    it('takes the background from the nearest task row and the date format from an older one', async () => {
      let BACKGROUND = { backgroundColor: { red: 1 } };
      let { google, source } = setup({
        grid: [
          HEADER,
          rowOf({
            'Task #': 1,
            'Task ID': 'T-1',
            'Started': ruled('', { format: DATETIME }),
          }),
          rowOf({
            'Task #': 2,
            'Task ID': 'T-2',
            'Started': ruled('', { format: BACKGROUND }),
          }),
        ],
      });
      await source.appendRow(patch, 'Task ID', 'Task #');
      let started = google.state.grid[3][COLUMN.Started].format;
      assert.deepEqual(started, { backgroundColor: { red: 1 }, numberFormat: DATETIME.numberFormat });
    });

    it('copies no formula that has no reference to its own row and no array formula', async () => {
      let { google, source } = setup({
        grid: [
          HEADER,
          rowOf({
            'Task #': 1,
            'Task ID': 'T-1',
            'Notification': formula('=ARRAYFORMULA(B2:B3)', 'T-1'),
          }),
          rowOf({
            'Task #': 2,
            'Task ID': 'T-2',
            'Output': formula('=SUM(1,2)', '3'),
          }),
        ],
      });
      await source.appendRow(patch, 'Task ID', 'Task #');
      let added = google.state.grid[3];
      assert.equal(added[COLUMN.Output], '', 'a one-off formula is not copied');
      assert.equal(added[COLUMN.Notification], '', 'an array formula is not copied');
    });

    it('keeps a value the patch writes over a formula that only existing rows hold, and copies a Task # formula instead', async () => {
      let { google, source } = setup({
        grid: [
          HEADER,
          rowOf({
            'Task #': formula('=ROW(B2)-1', '1'),
            'Task ID': 'T-1',
            'Status': formula('=B2', 'T-1'),
          }),
        ],
      });
      await source.appendRow({
        ...patch,
        Status: 'New',
      }, 'Task ID', 'Task #');
      let added = google.state.grid[2];
      assert.equal(added[COLUMN.Status].formula, undefined, 'the patch value wins');
      assert.equal(added[COLUMN.Status].value ?? added[COLUMN.Status], 'New');
      assert.equal(added[COLUMN['Task #']].formula, '=ROW(B3)-1', 'the Task # formula is copied');
    });

    it('adds the row with a warning when no free row and no task row above holds a format, a choice list or a formula', async () => {
      let { google, source } = setup({
        grid: [
          HEADER,
          rowOf({
            'Task #': 1,
            'Task ID': 'T-1',
          }),
        ],
      });
      let result = await source.appendRow(patch, 'Task ID', 'Task #');
      assert.equal(result.created, true);
      assert.equal(result.warnings.length, 1);
      assert.match(result.warnings[0], /added without formats, choice lists or formulas/);
      assert.equal(google.state.grid[2][COLUMN['Task ID']], 'T-NEW');
    });
  });
});
