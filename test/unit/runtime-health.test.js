import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { it } from 'node:test';

import { healthGate } from '../../src/node/runtime-continuity/release-launch.js';

const EXPECTED = { generation: 7, commit: 'candidate' };
const READY = JSON.stringify({ identity: EXPECTED, health: { ok: true } });

async function checkStartup(t, respond, timeoutMs) {
  let server = http.createServer((request, response) => {
    assert.equal(request.url, '/api/runtime/continuity');
    respond(response);
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return healthGate({ port: server.address().port, expect: EXPECTED, timeoutMs, intervalMs: 10 });
}

it('retries an interrupted response and a 503 with a healthy body before accepting the real reply', async t => {
  let calls = 0;
  let result = await checkStartup(t, response => {
    calls++;
    if (calls === 1) {
      response.write('{"identity":');
      setImmediate(() => response.destroy());
      return;
    }
    if (calls === 2) response.statusCode = 503;
    response.end(READY);
  }, 3000);
  assert.deepEqual([result.ok, calls], [true, 3]);
});

it('a partial response cannot hold the offline rollback past the startup deadline', { timeout: 3000 }, async t => {
  let result = await checkStartup(t, response => {
    response.write('{"identity":');
    let trickle = setInterval(() => response.write(' '), 20);
    response.once('close', () => clearInterval(trickle));
  }, 200);
  assert.equal(result.ok, false);
  assert.ok(result.elapsedMs < 1500);
});
