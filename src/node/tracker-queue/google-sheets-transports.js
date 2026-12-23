import { GoogleAuthRequiredError } from '../google-workspace/google-account.js';
import { WorkspaceMcpError } from '../google-workspace/mcp-client.js';

const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';

/**
 * @param {{ userEnteredValue?: Record<string, any>, effectiveValue?: Record<string, any>, userEnteredFormat?: object, dataValidation?: object }} cell of the Sheets API
 * @returns {SheetCell}
 */
function sheetCell({ userEnteredValue: own, effectiveValue: shown, userEnteredFormat: format, dataValidation: validation }) {
  return {
    value: own?.stringValue ?? own?.numberValue ?? own?.boolValue,
    formula: own?.formulaValue,
    error: shown?.errorValue?.type,
    computed: Boolean(shown) && !own,
    format,
    validation,
  };
}

// Text stays text, also when it starts with `=`.
function enteredValue(value) {
  if (typeof value === 'boolean') return { boolValue: value };
  return typeof value === 'number' ? { numberValue: value } : { stringValue: String(value) };
}

const REFUSAL_CODES = new Set([
  'confirmation_required',
  'google_auth_required',
  'permission_denied',
  'quota_exceeded',
  'scope_missing',
]);
// The Sheets MCP server answers a refusal of the Sheets API as a tool error with the API's status name.
const REFUSAL_NAMES = /\b(FAILED_PRECONDITION|INVALID_ARGUMENT|NOT_FOUND|PERMISSION_DENIED|RESOURCE_EXHAUSTED|UNAUTHENTICATED)\b/;

/**
 * Whether Google refused a request, so nothing was written. After any other failure (no answer, a timeout, a server
 * error) the write may be stored.
 * @param {any} error
 * @returns {boolean}
 */
export function isRefused(error) {
  if (REFUSAL_CODES.has(error.code)) return true;
  if (error.code === 'tool_error') return REFUSAL_NAMES.test(error.message);
  return error.status >= 400 && error.status < 500 && error.status !== 408;
}

/** @param {string} name */
export function quoteSheet(name) {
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

/**
 * A cell as Sheets stores it: a formula or a value of its own. Text that starts with `=` is a value.
 * @typedef {{ value?: string|number|boolean, formula?: string, error?: string, computed?: boolean, format?: object, validation?: object }} SheetCell
 * @typedef {{ row: number, column: number, rows: SheetCell[][] }} SheetBlock 1-based position of the first cell
 */

/**
 * How the Google Sheets task source reads and writes one spreadsheet. Values are read as displayed. A written
 * string is literal text (never parsed as a number, date or formula); a written number is a numeric cell.
 * @typedef {object} SheetsTransport
 * @property {string} access `mcp` or `rest`
 * @property {(range: string) => Promise<{ range?: string, values?: string[][] }>} readRange
 * @property {(ranges: string[]) => Promise<Array<{ range?: string, values?: string[][] }>>} readRanges fails when one
 *   of the ranges cannot be read
 * @property {() => Promise<string[]>} readTabNames
 * @property {(sheet: string, cells: Array<{ row: number, column: number, value: string|number }>) => Promise<void>} writeCells
 *   1-based row and column numbers
 * @property {(ranges: string[], options?: { computed?: boolean }) => Promise<{ sheetId: number, rowCount: number, blocks: SheetBlock[] }>} [readCells]
 *   what the cells hold, one block per range; `computed` also tells the cells a formula elsewhere fills,
 *   the formats and the validation rules
 * @property {(insert: { sheetId: number, row: number, column: number, cells: SheetCell[], prepared: boolean }) => Promise<void>} [insertRow]
 *   a new row with its cells in one request; nothing of a present row is overwritten. `prepared`: the cells carry the
 *   formats and validation, else the row takes them from the one above
 * @property {(ranges: string[], fields: string) => Promise<any[]>} [readSheets] the tabs of the ranges as the Sheets API
 *   describes them
 * @property {(requests: object[]) => Promise<void>} [batchUpdate] applied together or not at all
 * @property {() => Promise<string|undefined>} readTimeZone the spreadsheet's time zone
 * @property {(baseMs: number) => number} [pollDelayMs] how long to wait before the next poll
 */

/**
 * The official Google Sheets MCP server, through the Google Workspace plugin's client for the task queue
 * (metered against the daily MCP quota). Writes use `update_spreadsheet` `updateCells` with `stringValue` or
 * `numberValue` (`update_values` would parse `=1+1` or `0012` like typed input).
 * @param {object} options
 * @param {string} options.spreadsheetId
 * @param {{ callTool: (name: string, args: object) => Promise<any> }} options.client
 * @param {{ pollDelayMs: (options: { product: string, baseMs: number, callsPerPoll: number }) => number }} [options.usage]
 * @returns {SheetsTransport}
 */
export function createMcpSheetsTransport({ spreadsheetId, client, usage }) {
  /** @type {Map<string, number>} */
  let sheetIds = new Map();

  async function sheetId(sheet) {
    if (!sheetIds.has(sheet)) {
      let answer = await client.callTool('get_spreadsheet', {
        spreadsheetId,
        fields: [
          'sheets.properties.sheetId',
          'sheets.properties.title',
        ],
      });
      // The server wraps the Sheets API response in `content`.
      let spreadsheet = answer?.content ?? answer;
      for (let { properties } of spreadsheet?.sheets ?? []) sheetIds.set(properties.title, properties.sheetId ?? 0);
      if (!sheetIds.has(sheet)) throw new Error(`The spreadsheet has no "${sheet}" tab.`);
    }
    return sheetIds.get(sheet);
  }

  async function readRange(range) {
    return (await client.callTool('get_values', {
      spreadsheetId,
      range,
    })) ?? {};
  }

  return {
    access: 'mcp',
    readRange,
    async readRanges(ranges) {
      let answers = [];
      for (let range of ranges) answers.push(await readRange(range));
      return answers;
    },
    async readTabNames() {
      let answer = await client.callTool('get_spreadsheet', {
        spreadsheetId,
        fields: [
          'sheets.properties.title',
        ],
      });
      return ((answer?.content ?? answer)?.sheets ?? []).map(entry => entry.properties.title);
    },
    async readTimeZone() {
      let answer = await client.callTool('get_spreadsheet', {
        spreadsheetId,
        fields: [
          'properties.timeZone',
        ],
      });
      return (answer?.content ?? answer)?.properties?.timeZone;
    },
    async writeCells(sheet, cells) {
      let id = await sheetId(sheet);
      await client.callTool('update_spreadsheet', {
        spreadsheetId,
        requests: cells.map(({ row, column, value }) => ({
          updateCells: {
            start: {
              sheetId: id,
              rowIndex: row - 1,
              columnIndex: column - 1,
            },
            rows: [
              {
                values: [
                  {
                    userEnteredValue: enteredValue(value),
                  },
                ],
              },
            ],
            fields: 'userEnteredValue',
          },
        })),
      });
    },
    pollDelayMs(baseMs) {
      // An idle poll reads the task tab and the history tab.
      return usage ? usage.pollDelayMs({
        product: 'sheets',
        baseMs,
        callsPerPoll: 2,
      }) : baseMs;
    },
  };
}

/**
 * The Sheets REST API with the Google Workspace account's token: the queue's default access. Sheets REST has no
 * daily cap (per-minute limits only), so the queue leaves the MCP servers' daily quota to agents.
 * @param {object} options
 * @param {string} options.spreadsheetId
 * @param {(options?: { forceRefresh?: boolean }) => Promise<string>} options.getAccessToken
 * @param {typeof fetch} [options.fetch]
 * @returns {SheetsTransport}
 */
export function createRestSheetsTransport({ spreadsheetId, getAccessToken, fetch: fetchImpl = globalThis.fetch }) {
  let baseUrl = `${SHEETS_API}/${spreadsheetId}`;

  async function api(method, url, body) {
    for (let attempt = 0; ; attempt += 1) {
      let token = await getAccessToken({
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
      if (response.status === 401) throw new GoogleAuthRequiredError('Google refused the sign-in; sign in again.', 'token_refused');
      if (response.status === 429) throw new WorkspaceMcpError('quota_exceeded', 'Google Sheets rate limit reached; the queue retries later.');
      if (!response.ok) {
        throw Object.assign(new Error(`Google Sheets request failed (${response.status}): ${data.error?.message ?? response.statusText}`), { status: response.status });
      }
      return data;
    }
  }

  async function batchUpdate(requests) {
    await api('POST', `${baseUrl}:batchUpdate`, {
      requests,
    });
  }

  async function readSheets(ranges, fields) {
    let query = new URLSearchParams([
      ...ranges.map(range => ['ranges', range]),
      ['fields', fields],
      ['prettyPrint', 'false'],
    ]);
    return (await api('GET', `${baseUrl}?${query}`)).sheets;
  }

  return {
    access: 'rest',
    batchUpdate,
    readSheets,
    async readRange(range) {
      return api('GET', `${baseUrl}/values/${encodeURIComponent(range)}?valueRenderOption=FORMATTED_VALUE`);
    },
    async readRanges(ranges) {
      let query = new URLSearchParams([
        ...ranges.map(range => ['ranges', range]),
        ['valueRenderOption', 'FORMATTED_VALUE'],
      ]);
      return (await api('GET', `${baseUrl}/values:batchGet?${query}`)).valueRanges;
    },
    async readTabNames() {
      let data = await api('GET', `${baseUrl}?fields=sheets.properties.title`);
      return data.sheets.map(entry => entry.properties.title);
    },
    // The grid read names what is a formula; the values API shows a formula and text starting with `=` alike.
    async readCells(ranges, { computed = false } = {}) {
      let value = computed ? 'effectiveValue,userEnteredFormat,dataValidation' : 'effectiveValue(errorValue(type))';
      let fields = `sheets(properties(sheetId,gridProperties(rowCount)),data(startRow,startColumn,rowData(values(userEnteredValue,${value}))))`;
      let [{ properties, data: blocks }] = await readSheets(ranges, fields);
      return {
        sheetId: properties.sheetId ?? 0,
        rowCount: properties.gridProperties.rowCount,
        blocks: blocks.map(block => ({
          row: (block.startRow ?? 0) + 1,
          column: (block.startColumn ?? 0) + 1,
          rows: (block.rowData ?? []).map(({ values = [] }) => values.map(sheetCell)),
        })),
      };
    },
    async insertRow({ sheetId, row, column, cells, prepared }) {
      await api('POST', `${baseUrl}:batchUpdate`, {
        requests: [
          {
            insertDimension: {
              range: {
                sheetId,
                dimension: 'ROWS',
                startIndex: row - 1,
                endIndex: row,
              },
              inheritFromBefore: !prepared,
            },
          },
          {
            updateCells: {
              start: {
                sheetId,
                rowIndex: row - 1,
                columnIndex: column - 1,
              },
              rows: [
                {
                  values: cells.map(({ value, formula, format, validation }) => ({
                    ...(formula ? { userEnteredValue: { formulaValue: formula } } : {}),
                    ...(value === undefined ? {} : { userEnteredValue: enteredValue(value) }),
                    ...(format ? { userEnteredFormat: format } : {}),
                    ...(validation ? { dataValidation: validation } : {}),
                  })),
                },
              ],
              fields: prepared ? 'userEnteredValue,userEnteredFormat,dataValidation' : 'userEnteredValue',
            },
          },
        ],
      });
    },
    async readTimeZone() {
      let data = await api('GET', `${baseUrl}?fields=properties.timeZone`);
      return data.properties?.timeZone;
    },
    async writeCells(sheet, cells) {
      let tab = quoteSheet(sheet);
      await api('POST', `${baseUrl}/values:batchUpdate`, {
        valueInputOption: 'RAW',
        data: cells.map(({ row, column, value }) => ({
          range: `${tab}!${columnLetter(column)}${row}`,
          values: [
            [
              value,
            ],
          ],
        })),
      });
    },
  };
}
