import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWorkspaceService } from '../../src/node/google-workspace/workspace-service.js';
import { createServiceRegistry } from '../../src/node/plugins/plugin-services.js';
import '../../src/node/tracker-queue/google-sheets-source.js';
import { createTaskSource } from '../../src/node/tracker-queue/task-sources.js';
import { createFakeGoogle, createMemorySecrets, filledByFormula, formula, signInFake } from './fixtures/fake-google-sheets.js';

const SPREADSHEET_ID = 'test-spreadsheet';
const SHEET = 'Agent tasks';
const HEADER = ['Task ID', 'Agent ID', 'Status', 'Task', 'Details', 'Claim', 'Session', 'Started', 'Finished', 'Notification', 'Output', 'Stage', 'Task #'];
const KINDS = {
  Started: 'datetime',
  Finished: 'datetime',
};

function rowOf(values) {
  return HEADER.map(name => values[name] ?? '');
}

describe('format-only repair of the tracker', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-format-repair-'));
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

  function grid() {
    return [
      HEADER,
      rowOf({
        'Task ID': 'T-1',
        'Task': 'First',
        'Started': 46380.5,
        'Finished': 46381.25,
      }),
      rowOf({
        'Task ID': 'T-2',
        'Task': 'Second',
        'Started': 46382.5,
      }),
    ];
  }

  it('lists the cells it would set in a dry run and writes nothing', async () => {
    let { google, source } = setup(grid());
    let result = await source.repairFormats({
      idField: 'Task ID',
      kinds: KINDS,
      taskIds: ['T-1'],
    });
    assert.equal(result.applied, false);
    assert.deepEqual(result.plan.map(({ rowKey, field }) => [rowKey, field]), [['2', 'Started'], ['2', 'Finished']]);
    assert.deepEqual(google.state.writes, []);
    assert.deepEqual(google.state.formatWrites, []);
  });

  it('sets only the missing number formats on apply, keeping values and other formats', async () => {
    let { google, source } = setup(grid());
    let before = JSON.stringify(google.state.grid);
    let result = await source.repairFormats({
      idField: 'Task ID',
      kinds: KINDS,
      taskIds: ['T-1'],
      apply: true,
    });
    assert.equal(result.applied, true);
    assert.equal(google.state.formatWrites.length, 2);
    assert.equal(google.state.grid[1][7], 46380.5);
    assert.equal(google.state.grid[1][8], 46381.25);
    assert.equal(JSON.stringify(google.state.grid), before, 'no value moved');
    assert.equal(google.state.cellFormats.get('2:8').numberFormat.type, 'DATE_TIME');
    assert.equal(google.state.cellFormats.get('2:9').numberFormat.type, 'DATE_TIME');
  });

  it('keeps a format the cell already has', async () => {
    let { google, source } = setup(grid());
    google.state.cellFormats.set('2:8', {
      numberFormat: {
        type: 'DATE',
        pattern: 'yyyy-mm-dd',
      },
    });
    let result = await source.repairFormats({
      idField: 'Task ID',
      kinds: KINDS,
      taskIds: ['T-1'],
    });
    assert.deepEqual(result.plan.map(({ field }) => field), ['Finished']);
    assert.equal(google.state.cellFormats.get('2:8').numberFormat.pattern, 'yyyy-mm-dd');
  });

  it('refuses the whole apply when a named task has no row or two rows', async () => {
    let { google, source } = setup([
      ...grid(),
      rowOf({
        'Task ID': 'T-1',
        'Task': 'Duplicate',
      }),
    ]);
    let result = await source.repairFormats({
      idField: 'Task ID',
      kinds: KINDS,
      taskIds: ['T-1', 'T-9'],
      apply: true,
    });
    assert.equal(result.applied, false);
    assert.deepEqual(result.refused, [
      {
        taskId: 'T-1',
        reason: 'duplicate_task_id',
      },
      {
        taskId: 'T-9',
        reason: 'no_row',
      },
    ]);
    assert.deepEqual(google.state.formatWrites, []);
  });

  it('rejects an unknown kind before any write', async () => {
    let { google, source } = setup(grid());
    await assert.rejects(source.repairFormats({
      idField: 'Task ID',
      kinds: {
        Started: 'money',
      },
      taskIds: ['T-1'],
      apply: true,
    }), /Unknown number format kind "money"/);
    assert.deepEqual(google.state.formatWrites, []);
  });

  function richGrid() {
    return [
      HEADER,
      rowOf({
        'Task ID': 'T-1',
        'Task': 'Numeric number',
        'Started': 46380.5,
        'Task #': 1,
        'Stage': formula('=ROW()', '1'),
      }),
      rowOf({
        'Task ID': 'T-2',
        'Task': 'Formula missing',
        'Started': 46382.5,
        'Task #': 2,
      }),
      rowOf({
        'Task ID': 'T-3',
        'Task': 'Text number',
        'Task #': '3',
        'Stage': filledByFormula('x'),
      }),
    ];
  }

  it('lists a Task # stored as text and leaves it unchanged, and lists no numeric Task #', async () => {
    let { google, source } = setup(richGrid());
    let before = JSON.stringify(google.state.grid);
    let result = await source.repairFormats({
      idField: 'Task ID',
      kinds: KINDS,
      taskIds: ['T-1', 'T-3'],
      apply: true,
    });
    assert.deepEqual(result.notRepaired, [
      {
        taskId: 'T-3',
        rowKey: '4',
        field: 'Task #',
        column: 13,
        reason: 'number_stored_as_text',
      },
    ]);
    assert.equal(JSON.stringify(google.state.grid), before, 'no value moved and the text Task # kept');
    assert.ok(google.state.formatWrites.every(({ column }) => column !== 13), 'no format set for Task #');
  });

  it('lists a computed cell without its formula and leaves it empty, and lists no present or spilled formula', async () => {
    let { google, source } = setup(richGrid());
    let before = JSON.stringify(google.state.grid);
    let result = await source.repairFormats({
      idField: 'Task ID',
      kinds: KINDS,
      taskIds: ['T-1', 'T-2', 'T-3'],
    });
    assert.deepEqual(result.notRepaired.map(({ taskId, field, reason }) => [taskId, field, reason]), [
      ['T-2', 'Stage', 'missing_formula'],
      ['T-3', 'Task #', 'number_stored_as_text'],
    ]);
    assert.equal(result.applied, false);
    assert.equal(JSON.stringify(google.state.grid), before);
    assert.deepEqual(google.state.writes, []);
  });

  it('sets the format of a row with a listed problem, and only that format', async () => {
    let { google, source } = setup(richGrid());
    let before = JSON.stringify(google.state.grid);
    let result = await source.repairFormats({
      idField: 'Task ID',
      kinds: KINDS,
      taskIds: ['T-2'],
      apply: true,
    });
    assert.deepEqual(result.plan.map(({ taskId, field }) => [taskId, field]), [['T-2', 'Started'], ['T-2', 'Finished']]);
    assert.deepEqual(result.notRepaired.map(({ field, reason }) => [field, reason]), [['Stage', 'missing_formula']]);
    assert.equal(result.applied, true);
    assert.equal(JSON.stringify(google.state.grid), before, 'the missing formula is not written');
    assert.equal(google.state.cellFormats.get('3:8').numberFormat.type, 'DATE_TIME');
  });

  it('skips the Task # check when the sheet has no Task # column', async () => {
    let grid = richGrid().map(row => row.slice(0, 12));
    let { source } = setup(grid);
    let result = await source.repairFormats({
      idField: 'Task ID',
      numberField: 'No such column',
      kinds: KINDS,
      taskIds: ['T-1'],
    });
    assert.deepEqual(result.notRepaired.filter(({ reason }) => reason === 'number_stored_as_text'), []);
  });

  // The apply reads the tab's rows, its formats, and both again before the write. `edit` comes before the numbered read.
  function editBeforeRead(google, number, edit) {
    let reads = 0;
    google.state.onRequest = ({ method }) => {
      if (method !== 'GET') return;
      reads += 1;
      if (reads === number) edit();
    };
  }

  function applyTo(source, taskIds) {
    return source.repairFormats({
      idField: 'Task ID',
      kinds: KINDS,
      taskIds,
      apply: true,
    });
  }

  for (let [read, when] of [
    [3, 'after the plan'],
    [4, 'after its rows were confirmed'],
  ]) it(`writes nothing when a row moved ${when}`, async () => {
    let { google, source } = setup(grid());
    editBeforeRead(google, read, () => {
      google.state.grid.splice(1, 0, google.state.grid.pop());
    });
    await assert.rejects(applyTo(source, ['T-1']), {
      code: 'row_changed',
    });
    assert.deepEqual(google.state.formatWrites, []);
  });

  it('keeps a format that was set after the plan and reports only the cells it wrote', async () => {
    let { google, source } = setup(grid());
    let ownerFormat = {
      numberFormat: {
        type: 'DATE',
        pattern: 'dd.mm.yyyy',
      },
    };
    editBeforeRead(google, 3, () => google.state.cellFormats.set('2:8', ownerFormat));
    let result = await applyTo(source, ['T-1']);
    assert.deepEqual(google.state.cellFormats.get('2:8'), ownerFormat);
    assert.deepEqual(google.state.formatWrites.map(({ row, column }) => [row, column]), [[2, 9]]);
    assert.equal(result.applied, true);
    assert.deepEqual(result.plan.map(({ field }) => field), ['Started', 'Finished']);
    assert.deepEqual(result.written.map(({ field }) => field), ['Finished']);
  });

  it('reports that nothing was written when every planned cell got a format meanwhile', async () => {
    let { google, source } = setup(grid());
    editBeforeRead(google, 3, () => {
      for (let key of ['2:8', '2:9']) google.state.cellFormats.set(key, {
        numberFormat: {
          type: 'DATE',
          pattern: 'dd.mm.yyyy',
        },
      });
    });
    let result = await applyTo(source, ['T-1']);
    assert.equal(result.applied, false);
    assert.deepEqual(result.written, []);
    assert.deepEqual(google.state.formatWrites, []);
  });

  it('fails when a format did not land', async () => {
    let { google, source } = setup(grid());
    google.state.afterNextWrite = () => google.state.cellFormats.delete('2:8');
    await assert.rejects(applyTo(source, ['T-1']), /number format of row 2, column 8 is not confirmed/);
  });
});
