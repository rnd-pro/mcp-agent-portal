import crypto from 'node:crypto';

const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const SHEETS_PREFIX = 'https://sheets.googleapis.com/v4/spreadsheets/';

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

/**
 * An in-memory Google Sheets values API and OAuth token endpoint, as a `fetch` replacement.
 * @param {object} options
 * @param {string} options.spreadsheetId
 * @param {string} options.sheet
 * @param {string[][]} options.grid rows of cell text, row 1 first
 */
export function createFakeGoogle({ spreadsheetId, sheet, grid }) {
  let state = {
    grid: grid.map(row => [...row]),
    accessTokens: new Set(),
    refreshTokens: new Map(),
    codes: new Map(),
    requests: [],
    writes: [],
    rejectNext401: 0,
    beforeWrite: null,
  };
  let tab = `'${sheet.replace(/'/g, '\'\'')}'`;

  function cell(row, column) {
    return state.grid[row - 1]?.[column - 1] ?? '';
  }

  function setCell(row, column, value) {
    while (state.grid.length < row) state.grid.push([]);
    let cells = state.grid[row - 1];
    while (cells.length < column) cells.push('');
    cells[column - 1] = value;
  }

  function width() {
    return Math.max(1, ...state.grid.map(row => row.length));
  }

  function rowRange(range) {
    let match = /^(.*)!(\d+):(\d+)$/.exec(range);
    if (!match || match[1] !== tab) throw new Error(`fake sheets: unexpected range ${range}`);
    let row = Number(match[2]);
    let values = trimRow(state.grid[row - 1] ?? []);
    return {
      range: `${tab}!A${row}:${columnLetter(width())}${row}`,
      ...(values.length ? { values: [values] } : {}),
    };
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
    let token = String(init.headers?.Authorization ?? '').replace(/^Bearer /, '');
    if (state.rejectNext401 > 0) {
      state.rejectNext401 -= 1;
      return respond(401, {
        error: {
          message: 'Request had invalid authentication credentials.',
        },
      });
    }
    if (!state.accessTokens.has(token)) {
      return respond(401, {
        error: {
          message: 'Request had invalid authentication credentials.',
        },
      });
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
      return respond(200, {
        spreadsheetId,
        valueRanges: url.searchParams.getAll('ranges').map(rowRange),
      });
    }
    if (init.method === 'GET' && rest.startsWith('values/')) {
      let range = decodeURIComponent(rest.slice('values/'.length));
      if (range !== tab) throw new Error(`fake sheets: unexpected range ${range}`);
      let height = state.grid.length;
      return respond(200, {
        range: `${tab}!A1:${columnLetter(width())}${height}`,
        majorDimension: 'ROWS',
        values: state.grid.map(trimRow),
      });
    }
    if (init.method === 'POST' && rest === 'values:batchUpdate') {
      let body = JSON.parse(init.body);
      await state.beforeWrite?.(body);
      for (let item of body.data) {
        let match = /^(.*)!([A-Z]+)(\d+)$/.exec(item.range);
        if (!match || match[1] !== tab) throw new Error(`fake sheets: unexpected range ${item.range}`);
        setCell(Number(match[3]), columnNumber(match[2]), item.values[0][0]);
      }
      state.writes.push(body);
      return respond(200, {
        totalUpdatedCells: body.data.length,
      });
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
        row[index] ?? '',
      ])));
    },
    /** Sign a refresh token in for `email` (a token file the queue can use). */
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
      if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/revoke') return respond(200, {});
      throw new Error(`fake google: unexpected request ${url}`);
    },
  };
}
