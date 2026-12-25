import { createSheetArchive } from './google-sheets-archive.js';
import { createRowAppend } from './google-sheets-append.js';
import { sheetCellValue, sheetNumberFormat } from './google-sheets-values.js';
import { createFormatRepair } from './google-sheets-format-repair.js';
import { isTimed } from './row-template.js';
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
 * @property {string} [historySheet] tab the owner moves finished rows to, with the same header ('' or null for none). Without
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
  let { spreadsheetId, sheet, headerRow = 1, historySheet: historyTab = DEFAULT_HISTORY_SHEET } = config ?? {};
  let historySheet = historyTab ?? '';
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

  async function readColumns() {
    let header = await transport.readRange(`${tab}!${headerRow}:${headerRow}`);
    return headerColumns(header?.values?.[0] ?? [], rangeStart(header?.range).column);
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

  /**
   * Which cells of the row lack a number format, and the id of their tab for the write. A transport that reads no
   * formats writes none, and neither does a write whose formats could not be read: the value matters more.
   * @param {string} range the written tab
   * @param {number} row
   * @param {string[]} timedFields
   * @returns {Promise<{ sheetId?: number, lacksFormat: (column: number) => boolean }>}
   */
  async function rowFormats(range, row, timedFields) {
    let unknown = {
      lacksFormat: () => false,
    };
    if (!timedFields.length || !transport.readCells) return unknown;
    try {
      let { sheetId, blocks: [block] } = await transport.readCells([`${range}!${row}:${row}`], { computed: true });
      return {
        sheetId,
        lacksFormat: column => !block?.rows[0]?.[column - block.column]?.format?.numberFormat,
      };
    } catch (error) {
      console.error(`[tracker-queue] the number formats of row ${row} cannot be read, so ${timedFields.join(', ')} is written without one: ${error.message}`);
      return unknown;
    }
  }

  async function writeRow(name, rowKey, patch, guard = {}, identity = undefined) {
    let range = quoteSheet(name);
    let row = rowNumber(rowKey);
    // Everything the write needs is read before the guard, so no request comes between the guard check and the write.
    // Sheets has no conditional write: a row moved while the write is under way, and a format set since the formats
    // were read, are still hit. `confirmWrite` finds the moved row; an overwritten format stays unnoticed.
    let zone = await timeZoneFor(patch);
    let { sheetId, lacksFormat } = await rowFormats(range, row, Object.keys(patch).filter(field => isTimed(patch[field])));
    let { columns, rows } = await readTable(range);
    assertRowGuard(rowKey, rows.find(item => item.rowKey === String(row))?.fields ?? {}, guard);
    let cells = Object.entries(patch).map(([name, value]) => {
      let column = columns.get(name);
      if (!column) throw new Error(`The tracker sheet has no "${name}" column in header row ${headerRow}.`);
      return {
        row,
        column,
        value: sheetCellValue(value, zone),
        ...(isTimed(value) && lacksFormat(column) ? { numberFormat: sheetNumberFormat(value) } : {}),
      };
    });
    if (!cells.length) return;
    let check = identity && createWriteCheck({
      rowKey: String(row),
      identity,
      patch,
      guard,
      rows,
      formatted: Object.keys(patch).filter((field, index) => cells[index].numberFormat),
    });
    try {
      await transport.writeCells(name, cells, sheetId);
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

    ...(transport.readCells ? {
      async holdsText(rowKey, field) {
        let column = (await readColumns()).get(field);
        let { blocks: [block] } = await transport.readCells([`${tab}!${rowKey}:${rowKey}`], { computed: true });
        let cell = block?.rows[0]?.[column - block.column];
        return !cell?.formula && !cell?.computed && typeof (cell?.value ?? '') === 'string';
      },
      appendRow: createRowAppend({
        transport,
        sheet,
        historySheet,
        headerRow,
        readColumns,
        readTable,
        lacksHistoryTab,
        timeZoneFor,
      }),
    } : {}),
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
