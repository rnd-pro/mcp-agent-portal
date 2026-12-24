import { GoogleAuthRequiredError } from '../google-workspace/google-account.js';
import { WorkspaceMcpError } from '../google-workspace/mcp-client.js';

const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';

/**
 * The field mask of an inserted row: a prepared row carries its template's formats and choice lists, and any cell
 * with its own format or choice list carries it even without a template.
 * @param {boolean} prepared
 * @param {Array<{ format?: object, validation?: object }>} cells
 * @returns {string}
 */
function insertFields(prepared, cells) {
  let fields = ['userEnteredValue'];
  if (prepared || cells.some(cell => cell.format)) fields.push('userEnteredFormat');
  if (prepared || cells.some(cell => cell.validation)) fields.push('dataValidation');
  return fields.join(',');
}

/**
 * A formula copied from a row above into the inserted row: the sheet shifts its relative references, so the copy
 * computes the new row. The source row is above the insert, so its index does not change.
 * @param {number} sheetId
 * @param {number} row the inserted row
 * @param {{ column: number, sourceRow: number }} formula
 * @returns {object} a copyPaste request of the Sheets API
 */
function copyFormulaRequest(sheetId, row, { column, sourceRow }) {
  return {
    copyPaste: {
      source: {
        sheetId,
        startRowIndex: sourceRow - 1,
        endRowIndex: sourceRow,
        startColumnIndex: column - 1,
        endColumnIndex: column,
      },
      destination: {
        sheetId,
        startRowIndex: row - 1,
        endRowIndex: row,
        startColumnIndex: column - 1,
        endColumnIndex: column,
      },
      pasteType: 'PASTE_FORMULA',
    },
  };
}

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
 * @property {(sheet: string, cells: Array<{ row: number, column: number, numberFormat: object }>) => Promise<void>} [writeNumberFormats] sets
 *   number formats only, never values; REST only
 * @property {(sheet: string, cells: Array<{ row: number, column: number, value: string|number, numberFormat?: object }>) => Promise<void>} writeCells
 *   1-based row and column numbers; `numberFormat` sets the format of a cell and leaves its value and other formatting
 * @property {(ranges: string[], options?: { computed?: boolean }) => Promise<{ sheetId: number, rowCount: number, blocks: SheetBlock[] }>} [readCells]
 *   what the cells hold, one block per range; `computed` also tells the cells a formula elsewhere fills,
 *   the formats and the validation rules
 * @property {(insert: { sheetId: number, row: number, column: number, cells: SheetCell[], prepared: boolean, formulas?: Array<{ column: number, sourceRow: number }> }) => Promise<void>} [insertRow]
 *   a new row with its cells in one batch; nothing of a present row is overwritten. `prepared`: the cells carry the
 *   formats and validation, else the row takes them from the one above; `formulas` are copied from the rows above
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

  async function tabId(sheet) {
    let data = await api('GET', `${baseUrl}?fields=sheets.properties(sheetId,title)`);
    let tab = data.sheets?.find(entry => entry.properties.title === sheet);
    if (!tab) throw new Error(`The spreadsheet has no "${sheet}" tab.`);
    return tab.properties.sheetId;
  }

  // A cell that takes a number format is written with its value in one batchUpdate. The mask names exactly the
  // fields the cell sets: the value, and the format only when it is missing. Other formatting stays as it was.
  function updateCellRequest(sheetId, { row, column, value, numberFormat }) {
    return {
      updateCells: {
        start: {
          sheetId,
          rowIndex: row - 1,
          columnIndex: column - 1,
        },
        rows: [
          {
            values: [
              {
                userEnteredValue: enteredValue(value),
                ...(numberFormat ? {
                  userEnteredFormat: {
                    numberFormat,
                  },
                } : {}),
              },
            ],
          },
        ],
        fields: numberFormat ? 'userEnteredValue,userEnteredFormat.numberFormat' : 'userEnteredValue',
      },
    };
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
    async insertRow({ sheetId, row, column, cells, prepared, formulas = [] }) {
      await batchUpdate([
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
            fields: insertFields(prepared, cells),
          },
        },
        ...formulas.map(formula => copyFormulaRequest(sheetId, row, formula)),
      ]);
    },
    async readTimeZone() {
      let data = await api('GET', `${baseUrl}?fields=properties.timeZone`);
      return data.properties?.timeZone;
    },
    // Sets number formats only; the cells' values are not part of the write.
    async writeNumberFormats(sheet, cells) {
      let sheetId = await tabId(sheet);
      await batchUpdate(cells.map(({ row, column, numberFormat }) => ({
        updateCells: {
          start: {
            sheetId,
            rowIndex: row - 1,
            columnIndex: column - 1,
          },
          rows: [
            {
              values: [
                {
                  userEnteredFormat: {
                    numberFormat,
                  },
                },
              ],
            },
          ],
          fields: 'userEnteredFormat.numberFormat',
        },
      })));
    },
    async writeCells(sheet, cells) {
      if (cells.some(cell => cell.numberFormat)) {
        let sheetId = await tabId(sheet);
        await batchUpdate(cells.map(cell => updateCellRequest(sheetId, cell)));
        return;
      }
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
