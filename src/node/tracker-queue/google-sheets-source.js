import { createGoogleAuth } from './google-auth.js';
import { assertRowGuard, registerTaskSourceType } from './task-sources.js';

const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const SPREADSHEET_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * @typedef {object} GoogleSheetsSourceConfig
 * @property {string} spreadsheetId
 * @property {string} sheet tab name
 * @property {number} [headerRow] row of the column headers (default 1); task rows follow it
 * @property {{ type?: string }} [auth] default `{ type: 'oauth' }`
 */

function quoteSheet(name) {
  return `'${name.replace(/'/g, '\'\'')}'`;
}

/**
 * @param {number} index 1-based column number
 * @returns {string}
 */
export function columnLetter(index) {
  let letters = '';
  for (let rest = index; rest > 0; rest = Math.floor((rest - 1) / 26)) {
    letters = String.fromCharCode(65 + ((rest - 1) % 26)) + letters;
  }
  return letters;
}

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
 * Values are read as displayed and written as raw text (never parsed as formulas). Sheets has no conditional
 * write, so the source has no `compareAndSet` and claims use the queue's timed claim-and-verify; each write
 * first re-reads the header and the row and refuses to write when the guarded values changed.
 * @param {GoogleSheetsSourceConfig} config
 * @param {{ auth?: import('./google-auth.js').GoogleAuth, fetch?: typeof fetch }} [deps]
 * @returns {import('./task-sources.js').TrackerTaskSource}
 */
export function createGoogleSheetsTaskSource(config, deps = {}) {
  let { spreadsheetId, sheet, headerRow = 1 } = config ?? {};
  if (!SPREADSHEET_ID_PATTERN.test(String(spreadsheetId ?? ''))) {
    throw new Error('The google-sheets tracker task source needs a spreadsheetId.');
  }
  if (!sheet) throw new Error('The google-sheets tracker task source needs a sheet (tab) name.');
  if (!Number.isInteger(headerRow) || headerRow < 1) throw new Error('The google-sheets headerRow must be a positive row number.');
  let fetchImpl = deps.fetch ?? globalThis.fetch;
  let auth = deps.auth ?? createGoogleAuth(config.auth, {
    fetch: fetchImpl,
  });
  let baseUrl = `${SHEETS_API}/${spreadsheetId}`;
  let tab = quoteSheet(sheet);

  async function api(method, url, body) {
    for (let attempt = 0; ; attempt += 1) {
      let token = await auth.getAccessToken({
        forceRefresh: attempt > 0,
      });
      let response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (response.status === 401 && attempt === 0) continue;
      let data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(`Google Sheets request failed (${response.status}): ${data.error?.message ?? response.statusText}`);
      }
      return data;
    }
  }

  function rowNumber(rowKey) {
    let row = Number(rowKey);
    if (!Number.isInteger(row) || row <= headerRow) throw new Error(`Tracker row ${rowKey} is not a task row.`);
    return row;
  }

  return {
    id: `google-sheets:${spreadsheetId}/${sheet}`,
    fixedFields: true,

    async listRows() {
      let data = await api('GET', `${baseUrl}/values/${encodeURIComponent(tab)}?valueRenderOption=FORMATTED_VALUE`);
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
      let ranges = [
        `${tab}!${headerRow}:${headerRow}`,
        `${tab}!${row}:${row}`,
      ].map(range => `ranges=${encodeURIComponent(range)}`).join('&');
      let data = await api('GET', `${baseUrl}/values:batchGet?${ranges}&valueRenderOption=FORMATTED_VALUE`);
      let [headerRange, rowRange] = data.valueRanges ?? [];
      let headerStart = rangeStart(headerRange?.range).column;
      let columns = headerColumns(headerRange?.values?.[0] ?? [], headerStart);
      assertRowGuard(rowKey, rowFields(columns, rowRange?.values?.[0] ?? [], rangeStart(rowRange?.range).column), guard);
      let updates = Object.entries(patch).map(([name, value]) => {
        let column = columns.get(name);
        if (!column) throw new Error(`The tracker sheet has no "${name}" column in header row ${headerRow}.`);
        return {
          range: `${tab}!${columnLetter(column)}${row}`,
          values: [
            [
              value,
            ],
          ],
        };
      });
      if (!updates.length) return;
      await api('POST', `${baseUrl}/values:batchUpdate`, {
        valueInputOption: 'RAW',
        data: updates,
      });
    },
  };
}

registerTaskSourceType('google-sheets', config => createGoogleSheetsTaskSource(/** @type {GoogleSheetsSourceConfig} */ (config)));
