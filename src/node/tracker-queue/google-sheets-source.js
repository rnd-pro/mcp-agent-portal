import { sheetCellValue } from './google-sheets-values.js';
import { columnLetter, createMcpSheetsTransport, createRestSheetsTransport, quoteSheet } from './google-sheets-transports.js';
import { assertRowGuard, registerTaskSourceType } from './task-sources.js';

export { columnLetter };

const SPREADSHEET_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const GOOGLE_WORKSPACE_SERVICE = 'googleWorkspace';

/**
 * @typedef {object} GoogleSheetsSourceConfig
 * @property {string} spreadsheetId
 * @property {string} sheet tab name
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
 * each write first re-reads the header and the row and refuses to write when the guarded values changed.
 * @param {GoogleSheetsSourceConfig} config
 * @param {{ transport: import('./google-sheets-transports.js').SheetsTransport }} deps
 * @returns {import('./task-sources.js').TrackerTaskSource & { pollDelayMs?: (baseMs: number) => number }}
 */
export function createGoogleSheetsTaskSource(config, deps = {}) {
  let { spreadsheetId, sheet, headerRow = 1 } = config ?? {};
  if (!SPREADSHEET_ID_PATTERN.test(String(spreadsheetId ?? ''))) {
    throw new Error('The google-sheets tracker task source needs a spreadsheetId.');
  }
  if (!sheet) throw new Error('The google-sheets tracker task source needs a sheet (tab) name.');
  if (!Number.isInteger(headerRow) || headerRow < 1) throw new Error('The google-sheets headerRow must be a positive row number.');
  let { transport } = deps;
  let tab = quoteSheet(sheet);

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

  return {
    id: `google-sheets:${spreadsheetId}/${sheet}`,
    fixedFields: true,
    nativeValues: true,
    ...(transport.pollDelayMs ? { pollDelayMs: baseMs => transport.pollDelayMs(baseMs) } : {}),

    async listRows() {
      let data = await transport.readRange(tab);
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
      return rows;
    },

    async updateRow(rowKey, patch, guard) {
      let row = rowNumber(rowKey);
      // Read before the row, so nothing comes between the guard check and the write.
      let zone = await timeZoneFor(patch);
      let headerRange = await transport.readRange(`${tab}!${headerRow}:${headerRow}`);
      let rowRange = await transport.readRange(`${tab}!${row}:${row}`);
      let headerStart = rangeStart(headerRange?.range).column;
      let columns = headerColumns(headerRange?.values?.[0] ?? [], headerStart);
      assertRowGuard(rowKey, rowFields(columns, rowRange?.values?.[0] ?? [], rangeStart(rowRange?.range).column), guard);
      let cells = Object.entries(patch).map(([name, value]) => {
        let column = columns.get(name);
        if (!column) throw new Error(`The tracker sheet has no "${name}" column in header row ${headerRow}.`);
        return {
          row,
          column,
          value: sheetCellValue(value, zone),
        };
      });
      if (cells.length) await transport.writeCells(sheet, cells);
    },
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
