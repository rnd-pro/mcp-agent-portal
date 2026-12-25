/**
 * Integration test: a request handler that throws or rejects ends its own request only. The client gets a neutral
 * answer, the log gets one line, and the server goes on.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';

import { createMcpHttpHandler } from '../../src/node/proxy/mcp-http-handler.js';
import { dispatch } from '../../src/node/server/api-routes.js';
import { startIsolatedWebServer } from './support/web-server.js';

const PRIVATE_TEXT = 'private /example/folder text';
// Larger than a socket takes at once, so it is still on its way when the handler fails.
const LONG_ANSWER = 'x'.repeat(20_000_000);
const NEUTRAL = { error: 'Internal server error' };

/** @type {Awaited<ReturnType<typeof startIsolatedWebServer>>} */
let portal;

before(async () => {
  portal = await startIsolatedWebServer();
});

after(() => portal?.stop());

/** @param {http.RequestListener} listener */
async function listen(t, listener) {
  let server = http.createServer(listener);
  await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return /** @type {import('node:net').AddressInfo} */ (server.address()).port;
}

function send(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
    signal: AbortSignal.timeout(3000),
  });
}

async function assertServing(base = portal.base) {
  assert.equal((await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(3000) })).status, 200);
}

/** The log lines of failed requests from now on. */
function failuresOf(t) {
  let logged = t.mock.method(console, 'error', () => {});
  return () => logged.mock.calls.map(call => call.arguments.join(' ')).filter(line => line.startsWith('[http]'));
}

describe('a body that is no JSON object', () => {
  for (let route of ['approve', 'reject']) {
    it(`gets 400 from /api/network-auth/${route}`, async (t) => {
      let failures = failuresOf(t);
      let url = `${portal.base}/api/network-auth/${route}`;
      for (let body of ['{', '', 'null', '7', '"text"']) {
        let response = await send(url, body);
        assert.equal(response.status, 400, body);
        assert.deepEqual(await response.json(), { error: 'The request body must be a JSON object' });
        await assertServing();
      }
      assert.equal((await send(url, '{"id":"unknown"}')).status, 404, 'a valid body is answered as before');
      assert.deepEqual(failures(), []);
    });
  }

  it('gets a JSON-RPC error from a session of the MCP endpoint', async () => {
    let opened = await send(`${portal.base}/mcp`, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
    let session = { 'mcp-session-id': opened.headers.get('mcp-session-id') };
    for (let body of ['null', '7', '[null]']) {
      let response = await send(`${portal.base}/mcp`, body, session);
      assert.equal((await response.json()).error.code, -32600, body);
    }
    await assertServing();
  });
});

describe('a handler that fails', () => {
  let failing = {
    'GET /throws': () => {
      throw new Error(PRIVATE_TEXT);
    },
    'GET /rejects': async () => {
      await null;
      throw new Error(`${PRIVATE_TEXT}\nsecond line`);
    },
    'GET /late': async (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('begun');
      await new Promise(resolve => setTimeout(resolve, 20));
      throw new Error(PRIVATE_TEXT);
    },
    'GET /ended': async (req, res) => {
      res.end(LONG_ANSWER);
      await null;
      throw new Error(PRIVATE_TEXT);
    },
    'GET /api/health': (req, res) => res.end('ok'),
  };
  let serve = async t => `http://127.0.0.1:${await listen(t, (req, res) => dispatch(failing, req, res))}`;

  for (let route of ['/throws', '/rejects']) {
    it(`${route}: gives a neutral 500 and one log line`, async (t) => {
      let failures = failuresOf(t);
      let base = await serve(t);
      let response = await fetch(`${base}${route}?token=example`, { signal: AbortSignal.timeout(3000) });
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), NEUTRAL);
      assert.equal(failures().length, 1);
      assert.ok(failures()[0].startsWith(`[http] GET ${route} failed: ${PRIVATE_TEXT}`) && !failures()[0].includes('\n'));
      await assertServing(base);
    });
  }

  it('cuts off an answer that has begun', async (t) => {
    let failures = failuresOf(t);
    let base = await serve(t);
    let response = await fetch(`${base}/late`, { signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200);
    await assert.rejects(response.text(), { name: 'TypeError' });
    assert.equal(failures().length, 1);
    await assertServing(base);
  });

  it('leaves an answer that has ended as it is', async (t) => {
    let failures = failuresOf(t);
    let base = await serve(t);
    let text = await (await fetch(`${base}/ended`)).text();
    assert.equal(text.length, LONG_ANSWER.length);
    assert.equal(failures().length, 1);
    await assertServing(base);
  });

  it('writes nothing when the client is gone', async (t) => {
    let failures = failuresOf(t);
    let fail;
    let gone;
    let written = 0;
    let routes = {
      ...failing,
      'GET /waits': (req, res) => {
        gone = once(res, 'close');
        t.mock.method(res, 'writeHead', () => written++);
        return new Promise((resolve, reject) => {
          fail = reject;
        });
      },
    };
    let port = await listen(t, (req, res) => dispatch(routes, req, res));
    let abort = new AbortController();
    let request = fetch(`http://127.0.0.1:${port}/waits`, { signal: abort.signal });
    while (!fail) await new Promise(resolve => setTimeout(resolve, 5));
    abort.abort();
    await assert.rejects(request);
    await gone;
    fail(new Error(PRIVATE_TEXT));
    await assertServing(`http://127.0.0.1:${port}`);
    assert.equal(written, 0);
    assert.equal(failures().length, 1);
  });

  it('behind the MCP endpoint gives a neutral 500', async (t) => {
    let failures = failuresOf(t);
    let handler = createMcpHttpHandler({
      tools: [],
      onToolCall: async () => ({}),
      onResourcesList: async () => {
        throw new Error(PRIVATE_TEXT);
      },
    });
    let url = `http://127.0.0.1:${await listen(t, handler)}/mcp`;
    let opened = await send(url, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
    let session = { 'mcp-session-id': opened.headers.get('mcp-session-id') };
    let response = await send(url, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'resources/list' }), session);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), NEUTRAL);
    assert.equal(failures().length, 1);
  });
});

describe('a request the Portal forwards to a backend server', () => {
  let forward = () => fetch(`${portal.base}/api/example?server=example`, { signal: AbortSignal.timeout(3000) });

  it('gets a neutral 500 when it cannot be sent', async (t) => {
    let failures = failuresOf(t);
    portal.proxyManager.servers.set('example', { port: 70000 });
    let response = await forward();
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), NEUTRAL);
    assert.equal(failures().length, 1);
    await assertServing();
  });

  it('is cut off when the backend breaks off its answer', async (t) => {
    let port = await listen(t, (req, res) => {
      res.writeHead(200, { 'Content-Length': '100' });
      res.write('begun');
      setTimeout(() => res.destroy(), 20);
    });
    portal.proxyManager.servers.set('example', { port });
    let response = await forward();
    assert.equal(response.status, 200);
    await assert.rejects(response.text(), { name: 'TypeError' });
    await assertServing();
  });
});
