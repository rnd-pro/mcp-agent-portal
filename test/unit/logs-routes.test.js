import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createLogsRoutes } from '../../src/node/server/routes/logs-routes.js';

/** @param {string} url */
function read(routes, url = '/api/logs') {
  let body = '';
  routes['GET /api/logs']({ url }, {
    writeHead() {},
    end: (text) => {
      body = text;
    },
  });
  return JSON.parse(body);
}

describe('console log buffer', () => {
  let originalError = console.error;
  // The capture wraps the console method it finds, so the test lines stay out of the test output.
  console.error = () => {};
  let routes = createLogsRoutes();
  let capture = console.error;
  console.error = originalError;

  it('serves no credentials from text, objects or serialized JSON', () => {
    let secrets = [
      'hunter2-value',
      'abcdefgh12345678',
      '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw',
      'plain-refresh-value',
      'object-token-value',
      'query-access-value',
      'database-pass-value',
    ];
    capture('[auth] Authorization: Bearer %s', `password=${secrets[0]}`);
    capture('[auth] Bearer', secrets[1]);
    capture(`[bot] request to /bot${secrets[2]}/getMe failed`);
    capture('[oauth] answer', `{"refresh_token":"${secrets[3]}"}`);
    capture('[config]', { nested: { token: secrets[4] } });
    capture(`[fetch] GET /callback?access_token=${secrets[5]}`);
    capture(`[db] connect postgres://portal:${secrets[6]}@localhost:5432/board failed`);

    let served = JSON.stringify(read(routes));
    for (let secret of secrets) assert.equal(served.includes(secret), false, secret);
    assert.ok(read(routes).entries.some((entry) => entry.source === 'bot'));
  });

  it('keeps a bounded number of bounded lines and answers an old sequence with the whole buffer', () => {
    for (let index = 0; index < 600; index += 1) capture(`line ${index}`, 'word '.repeat(1000));
    let { entries, seq } = read(routes);
    assert.equal(entries.length, 500);
    assert.ok(entries.every((entry) => entry.text.length <= 2048));
    assert.equal(read(routes, `/api/logs?since=${seq - 2}`).entries.length, 2);
    assert.equal(read(routes, `/api/logs?since=${seq + 100}`).entries.length, 500);
  });
});
