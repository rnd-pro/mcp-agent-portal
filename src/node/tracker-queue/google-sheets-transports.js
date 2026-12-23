import { GoogleAuthRequiredError } from '../google-workspace/google-account.js';
import { WorkspaceMcpError } from '../google-workspace/mcp-client.js';

const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';

/**
 * @param {{ userEnteredValue?: Record<string, any>, effectiveValue?: Record<string, any> }} cell of the Sheets API
 * @returns {SheetCell}
 */
function sheetCell({ userEnteredValue: own, effectiveValue: shown }) {
  return {
    value: own?.stringValue ?? own?.numberValue ?? own?.boolValue,
    formula: own?.formulaValue,
    error: shown?.errorValue?.type,
    computed: Boolean(shown) && !own,
  };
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
 * @typedef {{ value?: string|number|boolean, formula?: string, error?: string, computed?: boolean }} SheetCell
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
 * @property {(ranges: string[], options?: { computed?: boolean }) => Promise<{ rowCount: number, blocks: SheetBlock[] }>} [readCells]
 *   what the cells hold, one block per range; `computed` also tells the cells a formula elsewhere fills
 * @property {(sheet: string, count: number) => Promise<void>} [addRows] blank rows at the end of the tab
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
                    userEnteredValue: typeof value === 'number' ? {
                      numberValue: value,
                    } : {
                      stringValue: value,
                    },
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
        throw new Error(`Google Sheets request failed (${response.status}): ${data.error?.message ?? response.statusText}`);
      }
      return data;
    }
  }

  return {
    access: 'rest',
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
      let value = computed ? 'effectiveValue' : 'effectiveValue(errorValue(type))';
      let query = new URLSearchParams([
        ...ranges.map(range => ['ranges', range]),
        ['fields', `sheets(properties(gridProperties(rowCount)),data(startRow,startColumn,rowData(values(userEnteredValue,${value}))))`],
        ['prettyPrint', 'false'],
      ]);
      let data = await api('GET', `${baseUrl}?${query}`);
      let [{ properties, data: blocks }] = data.sheets;
      return {
        rowCount: properties.gridProperties.rowCount,
        blocks: blocks.map(block => ({
          row: (block.startRow ?? 0) + 1,
          column: (block.startColumn ?? 0) + 1,
          rows: (block.rowData ?? []).map(({ values = [] }) => values.map(sheetCell)),
        })),
      };
    },
    async addRows(sheet, count) {
      let data = await api('GET', `${baseUrl}?fields=sheets.properties(sheetId,title)`);
      let properties = data.sheets?.find(entry => entry.properties.title === sheet)?.properties;
      if (!properties) throw new Error(`The spreadsheet has no "${sheet}" tab.`);
      await api('POST', `${baseUrl}:batchUpdate`, {
        requests: [
          {
            appendDimension: {
              sheetId: properties.sheetId ?? 0,
              dimension: 'ROWS',
              length: count,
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
