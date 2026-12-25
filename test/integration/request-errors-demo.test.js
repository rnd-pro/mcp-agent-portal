/** Integration test: a malformed body does not end a Portal in public demo mode. */
import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';

import { startIsolatedWebServer } from './support/web-server.js';

/** @type {Awaited<ReturnType<typeof startIsolatedWebServer>>} */
let portal;

before(async () => {
  process.env.AGENT_PORTAL_DEMO_MODE = '1';
  portal = await startIsolatedWebServer();
});

after(() => portal?.stop());

for (let route of ['/api/chats/get', '/api/file', '/api/settings', '/api/mcp-call']) {
  it(`${route} answers a body that is no JSON object with 400`, async () => {
    let send = body => fetch(`${portal.base}${route}`, { method: 'POST', body, signal: AbortSignal.timeout(3000) });
    for (let body of ['{', 'null', '7']) {
      let response = await send(body);
      assert.equal(response.status, 400, body);
      assert.deepEqual(await response.json(), { error: 'The request body must be a JSON object' });
    }
    assert.notEqual((await send('{}')).status, 400, 'an object is answered as before');
    let health = await (await fetch(`${portal.base}/api/health`)).json();
    assert.equal(health.demoMode, true);
  });
}
