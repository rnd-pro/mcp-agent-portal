import { createSheetArchive } from './google-sheets-archive.js';
import { sheetCellValue, sheetNumberFormat, spills } from './google-sheets-values.js';
import { createFormatRepair } from './google-sheets-format-repair.js';
import { isTimed, placedWarnings, planRowTemplate, withValues } from './row-template.js';
import { columnLetter, createMcpSheetsTransport, createRestSheetsTransport, isRefused, quoteSheet } from './google-sheets-transports.js';
import { createWriteCheck, displacedReport, holdsOwnRow, judgeWrite } from './row-check.js';
import { assertRowGuard, registerTaskSourceType, RowChangedError, RowDisplacedError, WriteUnconfirmedError } from './task-sources.js';

export { columnLetter };

const SPREADSHEET_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const GOOGLE_WORKSPACE_SERVICE = 'googleWorkspace';
const DEFAULT_HISTORY_SHEET = 'History';
// Another request would meet the same refusal.
const REFUSED_CODES = new Set([
  'google_auth_required',
  'quota_exceeded',
]);

/**
 * @typedef {object} GoogleSheetsSourceConfig
 * @property {string} spreadsheetId
 * @property {string} sheet tab name
 * @property {string} [historySheet] tab the owner moves finished rows to, with the same header ('' for none). Without
 *   this setting a tab named `History` counts once it was read with a task ID column.
 * @property {string} [archiveBy] the installation whose queue moves finished rows to the history tab (default: none);
 *   needs `access` `rest`
 * @property {number} [headerRow] row of the column headers (default 1); task rows follow it
 * @property {'mcp' | 'rest'} [access] the official Sheets MCP server (metered daily quota) or the Sheets REST API;
 *   both use the Google Workspace plugin's sign-in. Default `rest`, which keeps the MCP daily quota for agents.
 */

function columnNumber(letters) {
  let number = 0;
  for (let char of letters) number = number * 26 + char.charCodeAt(0) - 64;
  return number;
}

/**
 * Top-left cell of an A1 range as the API reports it (`'Tab'!B3:F9`, `Tab!A1:Z1`).
 * @param {string} range
 * @returns {{ row: number, column: number }}
 */
export function rangeStart(range) {
  let cells = String(range ?? '').slice(String(range ?? '').lastIndexOf('!') + 1);
  let match = /^([A-Z]+)?(\d+)?/.exec(cells);
  return {
    row: match?.[2] ? Number(match[2]) : 1,
    column: match?.[1] ? columnNumber(match[1]) : 1,
  };
}

// Someone put a value in the cell. An unticked checkbox reads as false on rows nobody has filled.
const isFilled = cell => cell?.value !== undefined && cell.value !== false && String(cell.value).trim() !== '';

/** A row could not be added: the sheet's columns do not allow it. Nothing was written. */
export class RowAppendError extends Error {
  /**
   * @param {'missing_fields'|'formula_column'} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * The row after the last one a person or a queue filled. Formula cells do not fill a row, so a column with formulas
 * prepared far below the tasks does not move it.
 * @param {import('./google-sheets-transports.js').SheetBlock} block the whole tab
 * @param {number} headerRow
 */
function freeRow(block, headerRow) {
  let last = block.rows.findLastIndex(cells => cells.some(isFilled));
  return Math.max(headerRow, block.row + last) + 1;
}

// The number column is optional: a sheet without it gets no number. A Task # the sheet computes by formula, or one copied
// from a task row, is the sheet's own numbering, so the app writes none.
function numberedRow({ columns, numberField, patch, computed, formulas }) {
  let column = columns.get(numberField);
  return Boolean(numberField) && column !== undefined && !Object.hasOwn(patch, numberField)
    && !computed.has(column) && !formulas.some(item => item.column === column);
}

function assertWritable(values, { columns, computed }) {
  let formulas = Object.keys(values).filter(name => computed.has(columns.get(name)));
  if (formulas.length) {
    throw new RowAppendError('formula_column', `The tracker sheet computes ${formulas.join(', ')} by formula, so no row can be added.`);
  }
}

/**
 * The cells of the free row an append starts from: its own values, formulas, formats and choice lists.
 * @param {{ rows: Array<Array<object>> }|null} prepared the free row, read with its formats
 * @returns {Array<object>}
 */
function preparedCells(prepared) {
  return [...(prepared?.rows[0] ?? [])].map(({ value, formula, format, validation }) => ({
    // An unticked checkbox is the only value a free row holds.
    value,
    formula,
    format,
    validation,
  }));
}

/**
 * The formulas that may fill cells down to `row`, one per column at most: an array stops at the first cell with
 * content of its own. An array that such a cell broke (#REF!) keeps its column.
 * @param {import('./google-sheets-transports.js').SheetBlock} block the whole tab
 * @param {number} headerRow
 * @param {number} row
 * @returns {{ row: number, column: number }[]}
 */
function openArrays(block, headerRow, row) {
  let found = new Map();
  for (let at = headerRow; at < row; at += 1) {
    (block.rows[at - block.row] ?? []).forEach((cell, index) => {
      let column = block.column + index;
      if (spills(cell)) {
        found.set(column, {
          row: at,
          column,
          broken: cell.error === 'REF',
        });
      } else if ((cell.formula || isFilled(cell)) && !found.get(column)?.broken) {
        found.delete(column);
      }
    });
  }
  return [...found.values()];
}

/**
 * Column numbers by header name; the first column wins for a repeated name, blank headers are ignored.
 * @param {string[]} header
 * @param {number} firstColumn
 * @returns {Map<string, number>}
 */
function headerColumns(header, firstColumn) {
  let columns = new Map();
  header.forEach((cell, index) => {
    let name = String(cell ?? '').trim();
    if (name && !columns.has(name)) columns.set(name, firstColumn + index);
  });
  return columns;
}

function rowFields(columns, cells, firstColumn) {
  let fields = {};
  for (let [name, column] of columns) {
    let value = cells[column - firstColumn];
    fields[name] = value === undefined || value === null ? '' : String(value);
  }
  return fields;
}

/**
 * A Google Sheets tab as a tracker task source. The header row names the fields (map task roles to header names
 * with the queue's `fields` option); each later non-empty row is a task and its row key is the sheet row number.
 * Values are read as displayed. Progress and time values are written as numbers (a fraction, and a date serial of
 * the wall time in the spreadsheet's time zone), everything else as literal text (never parsed as formulas).
 * Sheets has no usable conditional write, so the source has no `compareAndSet` and claims use the queue's timed claim-and-verify;
 * each write first re-reads the tab and refuses to write when the guarded values changed, and then checks that the row
 * had not moved before the write arrived. Over REST the source can also add a row (`appendRow`); the
 * MCP server's reads do not tell a formula from text.
 * @param {GoogleSheetsSourceConfig} config
 * @param {{ transport: import('./google-sheets-transports.js').SheetsTransport }} deps
 * @returns {import('./task-sources.js').TrackerTaskSource & { pollDelayMs?: (baseMs: number) => number }}
 */
export function createGoogleSheetsTaskSource(config, deps = {}) {
  let { spreadsheetId, sheet, headerRow = 1, historySheet = DEFAULT_HISTORY_SHEET } = config ?? {};
  if (!SPREADSHEET_ID_PATTERN.test(String(spreadsheetId ?? ''))) {
    throw new Error('The google-sheets tracker task source needs a spreadsheetId.');
  }
  if (!sheet) throw new Error('The google-sheets tracker task source needs a sheet (tab) name.');
  if (!Number.isInteger(headerRow) || headerRow < 1) throw new Error('The google-sheets headerRow must be a positive row number.');
  let { transport } = deps;
  let tab = quoteSheet(sheet);
  let historyMissing = false;

  /** @type {string|null} read once, on the first write of a time */
  let timeZone = null;

  async function timeZoneFor(patch) {
    if (timeZone || !Object.values(patch).some(value => typeof value === 'object' && value?.type === 'time')) return timeZone;
    let zone = await transport.readTimeZone();
    if (!zone) throw new Error('The tracker sheet reports no time zone, so no date or time can be written.');
    timeZone = zone;
    return timeZone;
  }

  function rowNumber(rowKey) {
    let row = Number(rowKey);
    if (!Number.isInteger(row) || row <= headerRow) throw new Error(`Tracker row ${rowKey} is not a task row.`);
    return row;
  }

  // The columns whose cell in the free row a formula computes: its own formula, a value filled in from elsewhere, or
  // an array above that may still grow, with the columns beside it that it fills. `prepared` is the free row itself.
  async function freeRowCells(arrays, row, rowCount) {
    let rows = [...new Set(arrays.map(array => array.row).concat(row <= rowCount ? row : []))];
    if (!rows.length) return { computed: new Set(), prepared: null };
    let { blocks } = await transport.readCells(rows.map(number => `${tab}!${number}:${number}`), { computed: true });
    let cellsOf = number => blocks.find(block => block.row === number);
    let target = cellsOf(row);
    let changed = target?.rows[0]?.findIndex(isFilled) ?? -1;
    if (changed !== -1) throw new RowChangedError(String(row), columnLetter(target.column + changed));
    let columns = new Set();
    target?.rows[0]?.forEach((cell, index) => {
      if (cell.formula || cell.computed) columns.add(target.column + index);
    });
    for (let array of arrays) {
      columns.add(array.column);
      let beside = cellsOf(array.row);
      let column = array.column + 1;
      while (beside?.rows[0]?.[column - beside.column]?.computed) {
        columns.add(column);
        column += 1;
      }
    }
    return {
      computed: columns,
      prepared: target ?? null,
    };
  }

  /**
   * The number after the highest Task # on either tab, read as a number with or without a leading `#`. A history tab
   * that exists but cannot be read stops the append: a number reused from a partial read would collide.
   * @param {string} idField the Task ID column; only rows that hold one count
   * @param {string} numberField
   * @returns {Promise<number>}
   */
  async function nextTaskNumber(idField, numberField) {
    let tabs = [readTable()];
    if (!await lacksHistoryTab()) tabs.push(readTable(quoteSheet(historySheet)));
    let numbers = (await Promise.all(tabs)).flatMap(({ rows }) => rows
      .filter(item => String(item.fields[idField] ?? '').trim())
      .map(item => String(item.fields[numberField] ?? '').trim()));
    let highest = numbers.reduce((max, text) => (/^#?\d+$/.test(text) ? Math.max(max, Number(text.replace(/^#/, ''))) : max), 0);
    return highest + 1;
  }

  // The row is inserted, never written over a present one: rows that moved since the read are pushed down. What the
  // free row was prepared with (formulas, formats, validation) goes into the new row, and what it lacks comes from the
  // nearest task row above that has it. With `numberField` the new row takes the next numeric Task # unless the patch
  // names one or the sheet computes it by formula.
  async function appendRow(patch, idField, numberField = '') {
    let zone = await timeZoneFor(patch);
    let header = await transport.readRange(`${tab}!${headerRow}:${headerRow}`);
    let columns = headerColumns(header?.values?.[0] ?? [], rangeStart(header?.range).column);
    let missing = Object.keys(patch).filter(name => !columns.has(name));
    if (missing.length) {
      throw new RowAppendError('missing_fields', `The tracker sheet has no ${missing.join(', ')} column in header row ${headerRow}.`);
    }
    let { sheetId, rowCount, blocks: [block] } = await transport.readCells([tab], { computed: true });
    let idIndex = columns.get(idField) - block.column;
    let held = block.rows.findIndex((cells, index) => block.row + index > headerRow
      && String(cells[idIndex]?.value ?? '').trim() === String(patch[idField]).trim());
    if (held !== -1) {
      return {
        rowKey: String(block.row + held),
        created: false,
        warnings: [],
      };
    }
    let row = freeRow(block, headerRow);
    let { computed, prepared } = await freeRowCells(openArrays(block, headerRow, row), row, rowCount);
    let base = prepared?.column ?? 1;
    let template = planRowTemplate({
      block,
      headerRow,
      columns,
      idField,
      row,
      base,
      cells: preparedCells(prepared),
      computed,
      patchNames: Object.keys(patch),
    });
    let values = numberedRow({ columns, numberField, patch, computed, formulas: template.formulas })
      ? { ...patch, [numberField]: await nextTaskNumber(idField, numberField) }
      : patch;
    assertWritable(values, { columns, computed });
    await transport.insertRow({
      sheetId,
      row,
      column: base,
      cells: withValues(template.cells, values, { columns, base, zone }),
      prepared: Boolean(prepared),
      formulas: template.formulas,
    });
    let warnings = await placedAfterInsert({ row, idColumn: columns.get(idField), id: patch[idField], formulas: template.formulas, supplied: template.supplied });
    for (let warning of warnings) console.warn(`[tracker-queue] ${warning}`);
    return {
      rowKey: String(row),
      created: true,
      warnings,
    };
  }

  // The new row is read back by its number and checked; a mismatch is reported, never repaired.
  async function placedAfterInsert(check) {
    let { blocks: [placed] } = await transport.readCells([`${tab}!${check.row}:${check.row}`], { computed: true });
    return placedWarnings({ ...check, placed });
  }

  /** @param {{ range?: string, values?: string[][] }} data a whole tab */
  function tableOf(data) {
    let start = rangeStart(data.range);
    let values = data.values ?? [];
    let columns = headerColumns(values[headerRow - start.row] ?? [], start.column);
    let rows = [];
    values.forEach((cells, index) => {
      let row = start.row + index;
      if (row <= headerRow || !cells.some(cell => String(cell ?? '').trim())) return;
      rows.push({
        rowKey: String(row),
        fields: rowFields(columns, cells, start.column),
      });
    });
    return {
      columns,
      rows,
    };
  }

  async function readTable(range = tab) {
    return tableOf(await transport.readRange(range));
  }

  async function lacksHistoryTab() {
    let names = await transport.readTabNames();
    return !names.some(name => name.toLowerCase() === historySheet.toLowerCase());
  }

  /**
   * Sheets writes by row number, so a row that somebody moved after the guard's read leaves the write on another row.
   * That row is reported and never written again.
   * @param {import('./row-check.js').WriteCheck} check
   * @param {ReturnType<typeof tableOf>['columns']} columns
   * @param {string} range the written tab
   */
  async function confirmWrite(check, columns, range) {
    let after;
    try {
      let shown = await transport.readRange(`${range}!${check.rowKey}:${check.rowKey}`);
      if (holdsOwnRow(check, rowFields(columns, shown.values?.[0] ?? [], rangeStart(shown.range).column))) return;
      after = (await readTable(range)).rows;
    } catch (error) {
      throw new WriteUnconfirmedError(check, error);
    }
    let verdict = judgeWrite(check, after);
    if (verdict.landed) return;
    let report = displacedReport(verdict, check);
    if (report) throw new RowDisplacedError(report, check);
    throw new RowChangedError(check.rowKey, check.identity.id);
  }

  // Reads the row's formats before the table and the guard are read, so the extra call adds no gap before the guard.
  // Only a transport that reads formats can tell; the other transports write no format at all.
  async function rowHasFormat(range, row) {
    if (!transport.readCells) return () => true;
    let { blocks } = await transport.readCells([`${range}!${row}:${row}`], { computed: true });
    let block = blocks[0];
    return column => Boolean(block?.rows[0]?.[column - block.column]?.format?.numberFormat);
  }

  async function writeRow(name, rowKey, patch, guard = {}, identity = undefined) {
    let range = quoteSheet(name);
    let row = rowNumber(rowKey);
    // Read before the row, so nothing comes between the guard check and the write.
    let zone = await timeZoneFor(patch);
    let timedFields = Object.keys(patch).filter(field => isTimed(patch[field]));
    let hasFormat = timedFields.length ? await rowHasFormat(range, row) : () => true;
    let { columns, rows } = await readTable(range);
    assertRowGuard(rowKey, rows.find(item => item.rowKey === String(row))?.fields ?? {}, guard);
    let cells = Object.entries(patch).map(([name, value]) => {
      let column = columns.get(name);
      if (!column) throw new Error(`The tracker sheet has no "${name}" column in header row ${headerRow}.`);
      return {
        row,
        column,
        value: sheetCellValue(value, zone),
        ...(isTimed(value) && !hasFormat(column) ? { numberFormat: sheetNumberFormat(value) } : {}),
      };
    });
    if (!cells.length) return;
    let check = identity && createWriteCheck({
      rowKey: String(row),
      identity,
      patch,
      guard,
      rows,
    });
    try {
      await transport.writeCells(name, cells);
    } catch (error) {
      if (!check || isRefused(error)) throw error;
      throw new WriteUnconfirmedError({
        ...check,
        unanswered: true,
      }, error);
    }
    if (check) await confirmWrite(check, columns, range);
  }

  return {
    id: `google-sheets:${spreadsheetId}/${sheet}`,
    fixedFields: true,
    nativeValues: true,
    ...(transport.pollDelayMs ? { pollDelayMs: baseMs => transport.pollDelayMs(baseMs) } : {}),

    async listRows() {
      return (await readTable()).rows;
    },

    ...(historySheet && historySheet !== sheet ? {
      updateHistoryRow: (rowKey, patch, guard, identity) => writeRow(historySheet, rowKey, patch, guard, identity),

      async listWithHistory() {
        let history = {
          name: historySheet,
          configured: config.historySheet !== undefined,
          columns: [],
          rows: [],
        };
        if (historyMissing) historyMissing = await lacksHistoryTab();
        if (!historyMissing) {
          try {
            let [current, archive] = (await transport.readRanges([
              tab,
              quoteSheet(historySheet),
            ])).map(tableOf);
            return {
              rows: current.rows,
              history: {
                ...history,
                state: 'read',
                columns: [...archive.columns.keys()],
                rows: archive.rows,
              },
            };
          } catch (error) {
            if (REFUSED_CODES.has(error.code)) throw error;
            historyMissing = await lacksHistoryTab();
          }
        }
        return {
          rows: (await readTable()).rows,
          history: {
            ...history,
            state: historyMissing ? 'missing' : 'unreadable',
          },
        };
      },
    } : {}),

    updateRow: (rowKey, patch, guard, identity) => writeRow(sheet, rowKey, patch, guard, identity),

    archive: {
      by: config.archiveBy ?? null,
      headerRow,
      ...(transport.readSheets && historySheet && historySheet !== sheet ? createSheetArchive({
        transport,
        sheet,
        historySheet,
        headerRow,
      }) : {}),
    },

    ...(transport.readCells ? { appendRow } : {}),
    ...(transport.writeNumberFormats ? { repairFormats: createFormatRepair({ transport, sheet, readTable, headerRow }) } : {}),
  };
}

/**
 * The transport for a source config, through the Google Workspace plugin service (one sign-in for the queue and
 * agents).
 * @param {GoogleSheetsSourceConfig} config
 * @param {{ services?: { get: (name: string) => any } }} deps
 * @returns {import('./google-sheets-transports.js').SheetsTransport}
 */
function sheetsTransport(config, deps) {
  let workspace = deps.services?.get(GOOGLE_WORKSPACE_SERVICE);
  if (!workspace) throw new Error('The google-sheets tracker task source needs the google-workspace plugin.');
  let access = config.access ?? 'rest';
  if (access === 'mcp') {
    return createMcpSheetsTransport({
      spreadsheetId: config.spreadsheetId,
      client: workspace.client('queue', 'sheets'),
      usage: workspace.usage,
    });
  }
  if (access !== 'rest') throw new Error(`Unknown google-sheets access "${access}" (mcp or rest).`);
  return createRestSheetsTransport({
    spreadsheetId: config.spreadsheetId,
    getAccessToken: options => workspace.account.getAccessToken(options),
    fetch: workspace.fetch,
  });
}

registerTaskSourceType('google-sheets', (config, deps = {}) => {
  let sourceConfig = /** @type {GoogleSheetsSourceConfig} */ (config);
  return createGoogleSheetsTaskSource(sourceConfig, {
    transport: sheetsTransport(sourceConfig, deps),
  });
});
