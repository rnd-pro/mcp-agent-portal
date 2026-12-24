import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWorkspaceService } from '../../src/node/google-workspace/workspace-service.js';
import { createServiceRegistry } from '../../src/node/plugins/plugin-services.js';
import '../../src/node/tracker-queue/google-sheets-source.js';
import { createTaskSource } from '../../src/node/tracker-queue/task-sources.js';
import { createFakeGoogle, createMemorySecrets, signInFake } from './fixtures/fake-google-sheets.js';

const SPREADSHEET_ID = 'test-spreadsheet';
const SHEET = 'Agent tasks';
const HEADER = [
  'Task ID',
  'Status',
  'Progress',
  'Finished',
  'Notes',
];
const PERCENT = {
  type: 'PERCENT',
  pattern: '0%',
};
const DATE_TIME = {
  type: 'DATE_TIME',
  pattern: 'yyyy-mm-dd hh:mm:ss',
};
const DATE = {
  type: 'DATE',
  pattern: 'yyyy-mm-dd',
};
const WRITTEN_AT = Date.UTC(2026, 11, 16, 20, 30);

function serialOf(epochMs) {
  return (epochMs - Date.UTC(1899, 11, 30)) / 86_400_000;
}

describe('tracker number formats over the REST sheet', () => {
  let tmpDir;
  let google;
  let source;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-formats-'));
    google = createFakeGoogle({
      spreadsheetId: SPREADSHEET_ID,
      sheet: SHEET,
      grid: [
        HEADER,
        ['t-1', 'running', 0.1, '', 'first note'],
        ['t-2', 'running', '', '', ''],
      ],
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
    source = createTaskSource({
      type: 'google-sheets',
      spreadsheetId: SPREADSHEET_ID,
      sheet: SHEET,
      access: 'rest',
    }, {
      services,
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('sets the percent format of a progress cell that has none and keeps its value', async () => {
    await source.updateRow('2', {
      Progress: {
        type: 'progress',
        percent: 50,
      },
    }, {});

    assert.deepEqual(google.state.formatWrites, [{
      row: 2,
      column: 3,
      numberFormat: PERCENT,
    }]);
    assert.equal(google.state.grid[1][2], 0.5);
    assert.deepEqual(google.state.cellFormats.get('2:3'), {
      numberFormat: PERCENT,
    });
    assert.equal(google.state.grid[1][1], 'running');
  });

  it('leaves a present number format and the other formatting of a time cell as they are', async () => {
    let present = {
      numberFormat: {
        type: 'TEXT',
        pattern: '@',
      },
      textFormat: {
        bold: true,
      },
    };
    google.state.cellFormats.set('2:4', present);

    await source.updateRow('2', {
      Finished: {
        type: 'time',
        epochMs: WRITTEN_AT,
        dateOnly: false,
      },
    }, {});

    assert.deepEqual(google.state.formatWrites, []);
    assert.deepEqual(google.state.cellFormats.get('2:4'), present);
    assert.equal(google.state.grid[1][3], serialOf(WRITTEN_AT));
  });

  it('sets a missing format only on the cells of one write that lack it', async () => {
    google.state.cellFormats.set('2:3', {
      numberFormat: PERCENT,
    });

    await source.updateRow('2', {
      Progress: {
        type: 'progress',
        percent: 80,
      },
      Finished: {
        type: 'time',
        epochMs: WRITTEN_AT,
        dateOnly: false,
      },
    }, {});

    assert.deepEqual(google.state.formatWrites, [{
      row: 2,
      column: 4,
      numberFormat: DATE_TIME,
    }]);
    assert.equal(google.state.grid[1][2], 0.8);
  });

  it('keeps the format of a cell when only its text changes', async () => {
    let present = {
      numberFormat: {
        type: 'NUMBER',
        pattern: '0.00',
      },
    };
    google.state.cellFormats.set('2:5', present);

    await source.updateRow('2', {
      Notes: 'changed text',
    }, {});

    assert.deepEqual(google.state.formatWrites, []);
    assert.deepEqual(google.state.cellFormats.get('2:5'), present);
    assert.equal(google.state.grid[1][4], 'changed text');
  });

  it('gives a date-only value the date format', async () => {
    await source.updateRow('3', {
      Finished: {
        type: 'time',
        epochMs: WRITTEN_AT,
        dateOnly: true,
      },
    }, {});

    assert.deepEqual(google.state.formatWrites, [{
      row: 3,
      column: 4,
      numberFormat: DATE,
    }]);
    assert.equal(google.state.grid[2][3], Math.floor(serialOf(WRITTEN_AT)));
  });
});
