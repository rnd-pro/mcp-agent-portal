import crypto from 'node:crypto';

import { createFakeRowMoves } from './fake-row-moves.js';

const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const SHEETS_PREFIX = 'https://sheets.googleapis.com/v4/spreadsheets/';
const MCP_HOSTS = [
  'sheetsmcp.googleapis.com',
  'docsmcp.googleapis.com',
  'drivemcp.googleapis.com',
];
const SHEET_ID = 42;

/** The official Sheets MCP server's tools the fake serves, with their read-only annotations. */
export const FAKE_SHEETS_TOOLS = [
  {
    name: 'get_values',
    annotations: {
      readOnlyHint: true,
    },
  },
  {
    name: 'get_spreadsheet',
    annotations: {
      readOnlyHint: true,
    },
  },
  {
    name: 'update_values',
    annotations: {
      readOnlyHint: false,
    },
  },
  {
    name: 'update_spreadsheet',
    annotations: {
      readOnlyHint: false,
    },
  },
];

function respond(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
    },
  });
}

function columnNumber(letters) {
  let number = 0;
  for (let char of letters) number = number * 26 + char.charCodeAt(0) - 64;
  return number;
}

function columnLetter(index) {
  let letters = '';
  for (let rest = index; rest > 0; rest = Math.floor((rest - 1) / 26)) {
    letters = String.fromCharCode(65 + ((rest - 1) % 26)) + letters;
  }
  return letters;
}

function trimRow(row) {
  let end = row.length;
  while (end > 0 && (row[end - 1] ?? '') === '') end -= 1;
  return row.slice(0, end);
}

function idToken(email) {
  let part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ email })}.sig`;
}

function rpcResponse(message, { sse = false, sessionId } = {}) {
  let headers = {
    'Content-Type': sse ? 'text/event-stream' : 'application/json',
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
  };
  let body = sse ? `event: message\ndata: ${JSON.stringify(message)}\n\n` : JSON.stringify(message);
  return new Response(body, {
    status: 200,
    headers,
  });
}

const SERIAL_EPOCH = Date.UTC(1899, 11, 30);

// What a column's number format displays for a numeric cell; an unformatted number shows as it is.
const DISPLAY = {
  percent: value => `${Math.round(value * 100)}%`,
  date: value => new Date(SERIAL_EPOCH + Math.round(value * 86_400_000)).toISOString().slice(0, 10),
  grouped: value => value.toLocaleString('en-US'),
  datetime: value => new Date(SERIAL_EPOCH + Math.round(value * 86_400_000)).toISOString().slice(0, 16).replace('T', ' '),
};

/**
 * A formula cell of the fake. Any string in the grid is text, also one that starts with `=`.
 * @param {string} text
 * @param {string|number} [shown] what it displays
 * @param {string} [error] the type of the error it shows
 */
export function formula(text, shown = '', error = undefined) {
  return {
    formula: text,
    shown,
    error,
  };
}

/**
 * A cell with a format, a validation rule, a note or smart chips of its own.
 * @param {string|number|object} value
 * @param {{ format?: object, validation?: object, note?: string, chipRuns?: object[], textFormatRuns?: object[] }} rules
 */
export function ruled(value, rules) {
  return {
    value,
    ...rules,
  };
}

/**
 * A cell that a formula in another cell fills.
 * @param {string} shown
 */
export function filledByFormula(shown) {
  return {
    shown,
  };
}

function gridValue(value) {
  if (value === undefined || value === '') return undefined;
  return { [{ number: 'numberValue', boolean: 'boolValue' }[typeof value] ?? 'stringValue']: value };
}

// A cell of `spreadsheets.get`: the formula or value of its own, and what it shows.
function gridCell(value, computed) {
  if (value?.validation || value?.format) {
    return {
      ...gridCell(value.value, computed),
      ...(computed ? { userEnteredFormat: value.format, dataValidation: value.validation } : {}),
    };
  }
  let own = value?.formula ? { formulaValue: value.formula } : value?.shown !== undefined ? undefined : gridValue(value);
  let shown = value?.error ? { errorValue: { type: value.error } } : computed ? gridValue(value?.shown ?? value) : undefined;
  return {
    ...(own ? { userEnteredValue: own } : {}),
    ...(shown ? { effectiveValue: shown } : {}),
  };
}

/**
 * An in-memory Google Sheets spreadsheet behind the Sheets REST values API and the official Sheets MCP server
 * (Streamable HTTP; Docs and Drive answer with no tools), plus the OAuth token endpoint, as a `fetch`
 * replacement. `state.writes` records each write as `{ access, literal, cells }`. Cells keep the written text or
 * number; reads answer them as displayed.
 * @param {object} options
 * @param {string} options.spreadsheetId
 * @param {string} options.sheet
 * @param {Array<Array<string|number|boolean|object>>} options.grid rows of cell values, row 1 first
 * @param {Array<Array<string|number>>} [options.history] the rows of a `History` tab; without it the tab is missing
 * @param {string} [options.timeZone]
 * @param {number} [options.rowCount] rows of the tab, filled or not
 * @param {Record<string, 'percent'|'date'|'datetime'|'grouped'>} [options.formats] number format per header name of row 1
 */
export function createFakeGoogle({ spreadsheetId, sheet, grid, history, timeZone = 'Etc/UTC', formats = {}, rowCount = 1000 }) {
  let state = {
    grid: grid.map(row => [...row]),
    /** The rows of the `History` tab, or null without one. */
    history: history?.map(row => [...row]) ?? null,
    /** The `History` tab exists, but reads of it fail. */
    historyFails: false,
    /** How many of the next reads Google refuses for its rate limit. */
    refuseReads: 0,
    /** The read after the next one is refused. */
    refuseSecondRead: false,
    /** Called once, just before or just after the next write is stored: another person edits the sheet. */
    beforeNextWrite: null,
    afterNextWrite: null,
    /** Called with each Sheets REST request before it is answered. */
    onRequest: null,
    rowCount,
    /**
     * The next write: `before` fails with nothing stored, `after` fails with the cells stored; `hang-before` and
     * `hang-after` never answer, like a process that stopped there. `{ status, stored }` answers an HTTP error.
     */
    failNextWrite: null,
    accessTokens: new Set(),
    refreshTokens: new Map(),
    codes: new Map(),
    requests: [],
    writes: [],
    rejectNext401: 0,
    mcpSse: false,
    mcpQuotaExceeded: 0,
    mcpCalls: [],
    mcpSessions: new Set(),
    /** Number formats written by the queue, `row:column` → format; a value write keeps them. */
    cellFormats: new Map(),
    /** Each format-only write as `{ row, column, numberFormat }`. */
    formatWrites: [],
  };
  let tab = `'${sheet.replace(/'/g, '\'\'')}'`;

  function cell(row, column) {
    return state.grid[row - 1]?.[column - 1] ?? '';
  }

  function setCell(row, column, value, grid = state.grid) {
    if (row > state.rowCount) throw new Error(`fake sheets: row ${row} exceeds the grid of ${state.rowCount} rows`);
    while (grid.length < row) grid.push([]);
    let cells = grid[row - 1];
    while (cells.length < column) cells.push('');
    cells[column - 1] = value;
  }

  function displayed(value, index) {
    if (typeof value === 'boolean') return String(value).toUpperCase();
    if (value?.shown !== undefined) return value.shown;
    if (value?.value !== undefined) return displayed(value.value, index);
    if (typeof value !== 'number') return value ?? '';
    let format = DISPLAY[formats[state.grid[0]?.[index]]];
    return format ? format(value) : String(value);
  }

  let rowMoves = createFakeRowMoves({
    state,
    sheet,
    sheetId: SHEET_ID,
    displayed,
  });

  function moveRows(requests) {
    editOnce('beforeNextWrite');
    rowMoves.write(requests);
    state.writes.push({
      access: 'rest',
      moved: true,
    });
    editOnce('afterNextWrite');
  }

  function displayedRow(row) {
    return trimRow((row ?? []).map(displayed));
  }

  function width(grid = state.grid) {
    return Math.max(1, ...grid.map(row => row.length));
  }

  function gridOf(name) {
    if (name === tab) return state.grid;
    return name === '\'History\'' ? state.history : null;
  }

  function rowRange(range) {
    let match = /^(.*)!(\d+):(\d+)$/.exec(range);
    let grid = match && gridOf(match[1]);
    if (!grid) throw new Error(`fake sheets: unexpected range ${range}`);
    let row = Number(match[2]);
    let values = displayedRow(grid[row - 1]);
    return {
      range: `${match[1]}!A${row}:${columnLetter(width(grid))}${row}`,
      ...(values.length ? { values: [values] } : {}),
    };
  }

  let tabNames = () => [
    sheet,
    ...(state.history ? ['History'] : []),
  ];

  let tabProperties = () => tabNames().map((title, index) => ({
    properties: {
      sheetId: SHEET_ID + index,
      title,
    },
  }));

  function readValues(range) {
    if (range === '\'History\'') {
      if (!state.history) throw new Error('Unable to parse range: \'History\'');
      if (state.historyFails) throw new Error('Internal error encountered.');
      return {
        range: `'History'!A1:Z${state.rowCount}`,
        majorDimension: 'ROWS',
        values: state.history.map(displayedRow),
      };
    }
    if (range !== tab) return rowRange(range);
    return {
      range: `${tab}!A1:${columnLetter(width())}${state.rowCount}`,
      majorDimension: 'ROWS',
      values: state.grid.map(row => displayedRow(row)),
    };
  }

  // Only the parts the field mask names, as the real API answers.
  function readGrid(params) {
    let computed = params.get('fields').includes('userEnteredValue,effectiveValue,');
    let gridRow = (row, number) => ({
      values: (row ?? []).map((value, index) => {
        let cell = gridCell(value, computed);
        let format = state.cellFormats.get(`${number}:${index + 1}`);
        return computed && format ? {
          ...cell,
          userEnteredFormat: format,
        } : cell;
      }),
    });
    return {
      sheets: [
        {
          properties: {
            sheetId: SHEET_ID,
            gridProperties: {
              rowCount: state.rowCount,
            },
          },
          data: params.getAll('ranges').map((range) => {
            if (range === tab) return { rowData: state.grid.map((row, index) => gridRow(row, index + 1)) };
            let match = /^(.*)!(\d+):\2$/.exec(range);
            if (match?.[1] !== tab || Number(match[2]) > state.rowCount) throw new Error(`fake sheets: unexpected range ${range}`);
            return {
              startRow: Number(match[2]) - 1,
              rowData: [gridRow(state.grid[Number(match[2]) - 1], Number(match[2]))],
            };
          }),
        },
      ],
    };
  }

  function editOnce(when) {
    let edit = state[when];
    state[when] = null;
    edit?.();
  }

  function write(access, literal, cells) {
    editOnce('beforeNextWrite');
    for (let { row, column, value, history } of cells) setCell(row, column, value, history ? state.history : state.grid);
    state.writes.push({
      access,
      literal,
      cells,
    });
    editOnce('afterNextWrite');
  }

  // One batchUpdate of value and format masks: a cell's value where the mask names it, its number format where the
  // mask names one; the cell's other formatting and its other fields are left as they were.
  function writeMasked(requests) {
    let cells = [];
    for (let { updateCells } of requests) {
      let { start, rows, fields } = updateCells;
      if (start.sheetId !== SHEET_ID) throw new Error('Invalid sheetId.');
      let row = start.rowIndex + 1;
      let column = start.columnIndex + 1;
      if (row > state.rowCount) throw new Error(`fake sheets: row ${row} exceeds the grid of ${state.rowCount} rows`);
      let entry = rows[0].values[0];
      if (fields.includes('userEnteredFormat.numberFormat')) {
        let key = `${row}:${column}`;
        let numberFormat = entry.userEnteredFormat.numberFormat;
        state.cellFormats.set(key, {
          ...state.cellFormats.get(key),
          numberFormat,
        });
        state.formatWrites.push({
          row,
          column,
          numberFormat,
        });
      }
      if (fields.includes('userEnteredValue')) {
        let value = entry.userEnteredValue;
        cells.push({
          row,
          column,
          value: value.stringValue ?? value.numberValue ?? value.boolValue,
        });
      }
    }
    write('rest', true, cells);
  }

  // A PASTE_FORMULA copy as the Sheets API makes it: a relative row reference moves by the distance of the rows. This
  // models only relative row references of plain formulas; it is not proof of how Google Sheets treats other formulas.
  function copyFormula({ copyPaste }) {
    let { source, destination, pasteType } = copyPaste;
    if (pasteType !== 'PASTE_FORMULA' || source.startColumnIndex !== destination.startColumnIndex) {
      throw new Error('fake sheets: unexpected copy');
    }
    let from = state.grid[source.startRowIndex]?.[source.startColumnIndex];
    if (!from?.formula) throw new Error('fake sheets: the copied cell holds no formula');
    let offset = destination.startRowIndex - source.startRowIndex;
    let text = from.formula.replace(/(?<![\w$])(\$?)([A-Z]{1,3})(\$?)(\d+)(?![\w(])/g, (match, col, letters, dollar, digits) => (
      dollar ? match : `${col}${letters}${Number(digits) + offset}`
    ));
    let target = state.grid[destination.startRowIndex];
    while (target.length <= destination.startColumnIndex) target.push('');
    target[destination.startColumnIndex] = formula(text);
  }

  // Both requests of one batchUpdate, and the copies after them. An array formula above fills the new row as it filled
  // the one it pushes down.
  function insertRow({ range, inheritFromBefore }, { start, rows: [{ values }], fields }, copies = []) {
    editOnce('beforeNextWrite');
    let row = range.startIndex + 1;
    if (range.sheetId !== SHEET_ID || start.sheetId !== SHEET_ID || start.rowIndex !== range.startIndex
      || range.endIndex !== row || range.dimension !== 'ROWS') throw new Error('fake sheets: unexpected request');
    if (row > state.rowCount + (inheritFromBefore ? 1 : 0)) throw new Error('fake sheets: the row is outside the grid');
    while (state.grid.length < row - 1) state.grid.push([]);
    let pushed = state.grid[row - 1] ?? [];
    let formulas = state.grid.flat().filter(value => value?.formula);
    let inserted = pushed.map(value => (value?.shown !== undefined && !value.formula ? value : ''));
    values.forEach((entry, index) => {
      let own = entry.userEnteredValue;
      let value = own?.formulaValue
        ? formulas.find(item => item.formula === own.formulaValue) ?? formula(own.formulaValue)
        : own?.stringValue ?? own?.numberValue ?? own?.boolValue ?? inserted[start.columnIndex + index] ?? '';
      let keeps = (fields.includes('dataValidation') && (entry.dataValidation || entry.userEnteredFormat))
        || (fields.includes('userEnteredFormat') && entry.userEnteredFormat);
      inserted[start.columnIndex + index] = keeps ? ruled(value, {
        format: entry.userEnteredFormat,
        validation: entry.dataValidation,
      }) : value;
    });
    state.grid.splice(row - 1, 0, inserted);
    copies.forEach(copyFormula);
    state.rowCount += 1;
    state.writes.push({
      access: 'rest',
      literal: true,
      inserted: row,
    });
    editOnce('afterNextWrite');
  }

  function storeWrite(store) {
    let failure = state.failNextWrite;
    state.failNextWrite = null;
    if (failure?.status) {
      if (failure.stored) store();
      return respond(failure.status, {
        error: {
          message: 'The write failed.',
        },
      });
    }
    if (failure === 'before') throw new TypeError('fetch failed');
    if (failure === 'hang-before') return new Promise(() => {});
    store();
    if (failure === 'after') throw new TypeError('fetch failed');
    if (failure === 'hang-after') return new Promise(() => {});
    return respond(200, {});
  }

  function refusedRead() {
    if (state.refuseSecondRead) {
      state.refuseSecondRead = false;
      state.refuseReads = 1;
      return false;
    }
    if (!state.refuseReads) return false;
    state.refuseReads -= 1;
    return true;
  }

  function bearer(init) {
    return String(init.headers?.Authorization ?? init.headers?.authorization ?? '').replace(/^Bearer /, '');
  }

  function unauthorized() {
    if (state.rejectNext401 > 0) {
      state.rejectNext401 -= 1;
      return true;
    }
    return false;
  }

  // Like the real server, get_values answers the values; get_spreadsheet and update_spreadsheet wrap the
  // Sheets API response in `content`.
  /** @type {Record<string, (args: object) => object>} */
  let sheetsTools = {
    get_values(args) {
      if (refusedRead()) throw new Error('Quota exceeded.');
      return readValues(args.range);
    },
    get_spreadsheet: () => ({
      content: {
        spreadsheetId,
        properties: {
          timeZone,
        },
        sheets: tabProperties(),
      },
    }),
    update_spreadsheet(args) {
      let cells = args.requests.map(({ updateCells }) => {
        let sheetId = updateCells?.start?.sheetId;
        if (sheetId !== SHEET_ID && !(state.history && sheetId === SHEET_ID + 1)) throw new Error('Invalid sheetId.');
        let value = updateCells.rows[0].values[0].userEnteredValue;
        return {
          row: updateCells.start.rowIndex + 1,
          column: updateCells.start.columnIndex + 1,
          value: value.stringValue ?? value.numberValue ?? String(value.formulaValue ?? ''),
          history: sheetId !== SHEET_ID,
          literal: !('formulaValue' in value) && updateCells.fields === 'userEnteredValue',
        };
      });
      write('mcp', cells.every(cell => cell.literal), cells.map(({ row, column, value, history }) => ({
        row,
        column,
        value,
        ...(history ? { history } : {}),
      })));
      return {
        content: {
          spreadsheetId,
          replies: cells.map(() => ({})),
        },
      };
    },
    update_values() {
      throw new Error('update_values parses input like the Sheets UI; the queue must not use it.');
    },
  };

  async function mcpServer(url, init) {
    if (unauthorized() || !state.accessTokens.has(bearer(init))) {
      return new Response('', {
        status: 401,
        headers: {
          'WWW-Authenticate': 'Bearer resource_metadata="https://example.test/.well-known/oauth-protected-resource"',
        },
      });
    }
    if (state.mcpQuotaExceeded > 0) {
      state.mcpQuotaExceeded -= 1;
      return new Response('{"error":"RESOURCE_EXHAUSTED"}', {
        status: 429,
        headers: {
          'Retry-After': '30',
        },
      });
    }
    let message = JSON.parse(String(init.body));
    if (message.id === undefined) return new Response(null, {
      status: 202,
    });
    let isSheets = url.hostname === 'sheetsmcp.googleapis.com';
    let reply = result => rpcResponse({
      jsonrpc: '2.0',
      id: message.id,
      result,
    }, {
      sse: state.mcpSse,
    });
    if (message.method === 'initialize') {
      let sessionId = `session-${crypto.randomBytes(4).toString('hex')}`;
      state.mcpSessions.add(sessionId);
      return rpcResponse({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: message.params.protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: url.hostname,
            version: '1',
          },
        },
      }, {
        sse: state.mcpSse,
        sessionId,
      });
    }
    if (message.method === 'tools/list') {
      return reply({
        tools: isSheets ? FAKE_SHEETS_TOOLS : [],
      });
    }
    if (message.method === 'tools/call') {
      let { name, arguments: args } = message.params;
      state.mcpCalls.push(name);
      let tool = isSheets ? sheetsTools[name] : null;
      if (!tool) return reply({
        isError: true,
        content: [
          {
            type: 'text',
            text: `Unknown tool ${name}`,
          },
        ],
      });
      if (args.spreadsheetId !== spreadsheetId) {
        return reply({
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Requested entity was not found.',
            },
          ],
        });
      }
      if (name === 'update_spreadsheet' && state.failNextWrite) return storeWrite(() => tool(args));
      try {
        return reply({
          content: [
            {
              type: 'text',
              text: JSON.stringify(tool(args)),
            },
          ],
        });
      } catch (error) {
        return reply({
          isError: true,
          content: [
            {
              type: 'text',
              text: error.message,
            },
          ],
        });
      }
    }
    return rpcResponse({
      jsonrpc: '2.0',
      id: message.id,
      error: {
        code: -32601,
        message: `Method ${message.method} not found`,
      },
    });
  }

  function issueTokens(email) {
    let accessToken = `access-${crypto.randomBytes(4).toString('hex')}`;
    state.accessTokens.add(accessToken);
    return {
      accessToken,
      email,
    };
  }

  async function tokenEndpoint(params) {
    if (params.get('grant_type') === 'refresh_token') {
      let email = state.refreshTokens.get(params.get('refresh_token'));
      if (!email) {
        return respond(400, {
          error: 'invalid_grant',
          error_description: 'Token has been expired or revoked.',
        });
      }
      let { accessToken } = issueTokens(email);
      return respond(200, {
        access_token: accessToken,
        expires_in: 3599,
        token_type: 'Bearer',
      });
    }
    let grant = state.codes.get(params.get('code'));
    let challenge = crypto.createHash('sha256').update(params.get('code_verifier') ?? '').digest('base64url');
    if (!grant || grant.challenge !== challenge || grant.redirectUri !== params.get('redirect_uri')) {
      return respond(400, {
        error: 'invalid_grant',
      });
    }
    state.codes.delete(params.get('code'));
    let { accessToken } = issueTokens(grant.email);
    let refreshToken = `refresh-${crypto.randomBytes(4).toString('hex')}`;
    state.refreshTokens.set(refreshToken, grant.email);
    return respond(200, {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: 3599,
      scope: grant.scope,
      id_token: idToken(grant.email),
      token_type: 'Bearer',
    });
  }

  async function sheetsApi(url, init) {
    state.onRequest?.({
      method: init.method,
      url,
    });
    if (unauthorized() || !state.accessTokens.has(bearer(init))) {
      return respond(401, {
        error: {
          message: 'Request had invalid authentication credentials.',
        },
      });
    }
    if (init.method === 'GET' && refusedRead()) {
      return respond(429, {
        error: {
          message: 'Quota exceeded.',
        },
      });
    }
    if (init.method === 'GET' && url.pathname === `/v4/spreadsheets/${spreadsheetId}`) {
      if (rowMoves.handlesRead(url.searchParams)) {
        try {
          return respond(200, rowMoves.read(url.searchParams.getAll('ranges')));
        } catch (error) {
          return respond(400, {
            error: {
              message: error.message,
            },
          });
        }
      }
      if (url.searchParams.has('ranges')) return respond(200, readGrid(url.searchParams));
      return respond(200, {
        properties: {
          timeZone,
        },
        sheets: tabProperties(),
      });
    }
    if (init.method === 'POST' && url.pathname === `/v4/spreadsheets/${spreadsheetId}:batchUpdate`) {
      let { requests } = JSON.parse(init.body);
      if (rowMoves.handlesWrite(requests)) return storeWrite(() => moveRows(requests));
      if (requests[0].updateCells) return storeWrite(() => writeMasked(requests));
      let [{ insertDimension }, { updateCells }, ...copies] = requests;
      return storeWrite(() => insertRow(insertDimension, updateCells, copies));
    }
    let rest = url.pathname.slice(`/v4/spreadsheets/${spreadsheetId}/`.length);
    if (!url.pathname.startsWith(`/v4/spreadsheets/${spreadsheetId}/`)) {
      return respond(404, {
        error: {
          message: 'Requested entity was not found.',
        },
      });
    }
    if (init.method === 'GET' && rest === 'values:batchGet') {
      try {
        return respond(200, {
          valueRanges: url.searchParams.getAll('ranges').map(readValues),
        });
      } catch (error) {
        return respond(state.historyFails ? 500 : 400, {
          error: {
            message: error.message,
          },
        });
      }
    }
    if (init.method === 'GET' && rest.startsWith('values/')) {
      return respond(200, readValues(decodeURIComponent(rest.slice('values/'.length))));
    }
    if (init.method === 'POST' && rest === 'values:batchUpdate') {
      let body = JSON.parse(init.body);
      let cells = body.data.map((item) => {
        let match = /^(.*)!([A-Z]+)(\d+)$/.exec(item.range);
        if (!match || !gridOf(match[1])) throw new Error(`fake sheets: unexpected range ${item.range}`);
        return {
          row: Number(match[3]),
          column: columnNumber(match[2]),
          value: item.values[0][0],
          ...(match[1] === tab ? {} : { history: true }),
        };
      });
      return storeWrite(() => write('rest', body.valueInputOption === 'RAW', cells));
    }
    throw new Error(`fake sheets: unexpected ${init.method} ${url.pathname}`);
  }

  return {
    state,
    cell,
    /** Rows as objects keyed by the header row (row 1). */
    records() {
      let header = state.grid[0];
      return state.grid.slice(1).map(row => Object.fromEntries(header.map((name, index) => [
        name,
        displayed(row[index], index),
      ])));
    },
    /** Sign a refresh token in for `email`. */
    grantRefreshToken(email) {
      let refreshToken = `refresh-${crypto.randomBytes(4).toString('hex')}`;
      state.refreshTokens.set(refreshToken, email);
      return refreshToken;
    },
    /** What the consent screen does: approve the request and redirect with a code. */
    approve(authUrl, email) {
      let url = new URL(authUrl);
      let code = `code-${crypto.randomBytes(4).toString('hex')}`;
      state.codes.set(code, {
        email,
        challenge: url.searchParams.get('code_challenge'),
        redirectUri: url.searchParams.get('redirect_uri'),
        scope: url.searchParams.get('scope'),
      });
      let redirect = new URL(url.searchParams.get('redirect_uri'));
      redirect.searchParams.set('code', code);
      redirect.searchParams.set('state', url.searchParams.get('state'));
      return redirect.toString();
    },
    /** @type {typeof fetch} */
    async fetch(input, init = {}) {
      let url = new URL(String(input));
      state.requests.push(`${init.method ?? 'GET'} ${url.origin}${url.pathname}`);
      if (url.toString() === TOKEN_URI) return tokenEndpoint(new URLSearchParams(String(init.body)));
      if (url.toString().startsWith(SHEETS_PREFIX)) return sheetsApi(url, init);
      if (MCP_HOSTS.includes(url.hostname)) return mcpServer(url, init);
      if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/revoke') return respond(200, {});
      throw new Error(`fake google: unexpected request ${url}`);
    },
  };
}

/** @returns {import('../../../src/node/ops/secret-store.js').SecretStore & { values: Map<string, string> }} */
export function createMemorySecrets() {
  let values = new Map();
  return {
    kind: 'file',
    values,
    get: key => values.get(key) ?? null,
    set(key, value) {
      values.set(key, value);
    },
    delete(key) {
      values.delete(key);
    },
  };
}

export const FAKE_CLIENT = {
  clientId: '123456789-fakeclient.apps.googleusercontent.com',
  clientSecret: 'fake-client-secret',
};

/**
 * Import the fake client and put a refresh token the fake token endpoint honours in the account's secret store
 * (a sign-in without the browser round trip).
 * @param {{ importClient: (input: object) => unknown }} account
 * @param {ReturnType<typeof createMemorySecrets>} secrets the account's secret store
 * @param {ReturnType<typeof createFakeGoogle>} google
 * @param {string} [email]
 */
export function signInFake(account, secrets, google, email = 'tester@example.com') {
  account.importClient(FAKE_CLIENT);
  secrets.set('google-refresh-token', google.grantRefreshToken(email));
}

// A tracker queue clock that moves only while the queue sleeps (the sleep still waits in real time), so a host
// pausing the test process between a claim's read and write cannot push the claim past maxWriteLagMs.
export function createInstallationClock() {
  let clock = Date.now();
  return {
    now: () => clock,
    sleep: ms => new Promise(resolve => setTimeout(() => {
      clock += ms;
      resolve();
    }, ms)),
  };
}
