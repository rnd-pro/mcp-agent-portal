/** Integration test: a Portal in public demo mode lists no interface theme and refuses every theme action and file. */
import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';

import { CALLER_ACTIONS } from '../../src/node/server/caller-actions.js';
import { startIsolatedWebServer } from './support/web-server.js';

const API = '/api/interface-themes';

/** @type {Awaited<ReturnType<typeof startIsolatedWebServer>>} */
let portal;

before(async () => {
  process.env.AGENT_PORTAL_DEMO_MODE = '1';
  portal = await startIsolatedWebServer();
});

after(() => portal?.stop());

it('answers the list empty', async () => {
  let response = await fetch(`${portal.base}${API}`);
  assert.equal(response.status, 200);
  let { themes, selection } = await response.json();
  assert.deepEqual(themes, []);
  assert.equal(selection.selected, null);
});

it('refuses the actions and the files, also from its own page', async () => {
  let headers = { origin: portal.base, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
  let actions = Object.keys(CALLER_ACTIONS).filter(route => route.startsWith(`POST ${API}/`));
  assert.equal(actions.length, 6);
  for (let route of actions) {
    let response = await fetch(`${portal.base}${route.slice('POST '.length)}`, { method: 'POST', headers, body: '{}' });
    assert.equal(response.status, 404, route);
  }
  let file = await fetch(`${portal.base}/interface-themes/sample-layout/${'0'.repeat(64)}/theme.js`);
  assert.equal(file.status, 404);
});
