/**
 * Integration test: cross-site protection of the portal's HTTP and WebSocket surface.
 *
 * Plays the requests a foreign web page in the user's browser can send (simple POSTs, preflights, WebSockets,
 * DNS-rebound hosts) against a real portal server, and checks that the portal's own UI, loopback tools and
 * non-browser clients (CLI, MCP, agents) keep working.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const EVIL = 'https://evil.example';
const TEST_ENV_KEYS = [
  'PORTAL_LOCAL_GATEWAY_DIR',
  'PORTAL_CONFIG_PATH',
  'PORTAL_CHATS_DIR',
  'PORTAL_STATE_DIR',
  'PORTAL_STATE_PATH',
  'PORTAL_WAL_PATH',
];

let stateDir;
let originalEnv;
let server;
let proxyManager;
let stateGraphModule;
let port;

/**
 * One raw HTTP request, so Host and browser headers are exactly as given.
 * @param {{ method?: string, path: string, headers?: Record<string, string>, body?: string }} options
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, text: string }>}
 */
function send({ method = 'GET', path: target, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    let req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: target,
      headers: {
        host: `127.0.0.1:${port}`,
        ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }),
        ...headers,
      },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => {
        text += chunk;
      });
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text,
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

let createChat = (name, headers) => send({
  method: 'POST',
  path: '/api/chats',
  headers,
  body: JSON.stringify({ name }),
});

async function chatNames() {
  let { text } = await send({ path: '/api/chats' });
  return JSON.parse(text).chats.map((chat) => chat.name);
}

/**
 * @param {Record<string, string>} headers
 * @returns {Promise<string>} 'open' or the refusal
 */
function openSocket(headers) {
  return new Promise((resolve) => {
    let ws = new WebSocket(`ws://127.0.0.1:${port}/ws/chat`, { headers });
    let timer = setTimeout(() => {
      ws.terminate();
      resolve('timeout');
    }, 3000);
    ws.on('open', () => {
      clearTimeout(timer);
      ws.close();
      resolve('open');
    });
    ws.on('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      resolve(`refused ${res.statusCode}`);
    });
    ws.on('error', (error) => {
      clearTimeout(timer);
      resolve(`error ${error.message}`);
    });
  });
}

let mcpInitialize = (headers = {}) => send({
  method: 'POST',
  path: '/mcp',
  headers: {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...headers,
  },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: {
        name: 'cross-site-test',
        version: '1',
      },
    },
  }),
});

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-portal-cross-site-'));
  originalEnv = Object.fromEntries(TEST_ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.PORTAL_LOCAL_GATEWAY_DIR = path.join(stateDir, 'local-gateway');
  process.env.PORTAL_CONFIG_PATH = path.join(stateDir, 'agent-portal.json');
  process.env.PORTAL_CHATS_DIR = path.join(stateDir, 'agent-portal-chats');
  process.env.PORTAL_STATE_DIR = stateDir;
  process.env.PORTAL_STATE_PATH = path.join(stateDir, 'agent-portal-state.json');
  process.env.PORTAL_WAL_PATH = path.join(stateDir, 'agent-portal.wal');
  let projectRoot = path.join(stateDir, 'project');
  fs.mkdirSync(projectRoot, { recursive: true });
  let { startWebServer } = await import('../../src/node/server/web-server.js');
  stateGraphModule = await import('../../src/node/state-graph.js');
  ({ server, proxyManager } = startWebServer(projectRoot));
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  port = server.address().port;
});

after(async () => {
  proxyManager?.stopAll();
  if (server?.listening) {
    let closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
  let sg = stateGraphModule?.getStateGraph();
  if (sg) {
    await sg.flushChatWrites();
    sg.flush();
  }
  for (let key of TEST_ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  fs.rmSync(stateDir, {
    recursive: true,
    force: true,
  });
});

describe('cross-site protection', () => {
  it('refuses a foreign page: simple POST, preflight, MCP and WebSocket', async () => {
    let marker = `foreign-${Date.now()}`;
    let simple = await createChat(marker, {
      origin: EVIL,
      'sec-fetch-site': 'cross-site',
      'content-type': 'text/plain;charset=UTF-8',
    });
    assert.equal(simple.status, 403);
    assert.ok(!(await chatNames()).includes(marker), 'no chat was created');

    let preflight = await send({
      method: 'OPTIONS',
      path: '/api/chats',
      headers: {
        origin: EVIL,
        'access-control-request-method': 'POST',
      },
    });
    assert.equal(preflight.status, 403);
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);

    let mcp = await mcpInitialize({ origin: EVIL });
    assert.equal(mcp.status, 403);
    assert.equal(mcp.headers['access-control-allow-origin'], undefined);

    assert.equal(await openSocket({ origin: EVIL }), 'refused 403');
    assert.equal(await openSocket({ origin: 'null' }), 'refused 403');
  });

  it('refuses writes and sockets from a page that another local server serves on a different port', async () => {
    let marker = `other-port-${Date.now()}`;
    let otherPage = {
      origin: 'http://localhost:6274',
      'sec-fetch-site': 'same-site',
    };
    let write = await createChat(marker, {
      'content-type': 'application/json',
      ...otherPage,
    });
    assert.equal(write.status, 403);
    assert.match(write.text, /another local page/);
    assert.ok(!(await chatNames()).includes(marker), 'no chat was created');
    assert.equal(await openSocket(otherPage), 'refused 403');
  });

  it('refuses a DNS-rebound host name, also for reads', async () => {
    let read = await send({
      path: '/api/chats',
      headers: {
        host: `rebind.evil.example:${port}`,
      },
    });
    assert.equal(read.status, 403);
    let write = await createChat('rebound', {
      host: `rebind.evil.example:${port}`,
      origin: `http://rebind.evil.example:${port}`,
      'content-type': 'application/json',
    });
    assert.equal(write.status, 403);
  });

  it('keeps the portal UI, LAN UI, the MCP endpoint for loopback tools, the desktop shell and non-browser clients working', async () => {
    let marker = `allowed-${Date.now()}`;
    let callers = {
      ownPage: {
        origin: `http://127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
      },
      localHostProxy: {
        origin: 'http://agent-portal.localhost',
        'sec-fetch-site': 'same-origin',
      },
      desktopShell: {
        origin: 'tauri://localhost',
      },
      lanPage: {
        host: `192.168.10.20:${port}`,
        origin: `http://192.168.10.20:${port}`,
        'sec-fetch-site': 'same-origin',
      },
      cli: {},
    };
    for (let [caller, headers] of Object.entries(callers)) {
      let res = await createChat(`${marker}-${caller}`, {
        'content-type': 'application/json',
        ...headers,
      });
      assert.equal(res.status, 200, caller);
    }
    let names = await chatNames();
    for (let caller of Object.keys(callers)) assert.ok(names.includes(`${marker}-${caller}`), caller);

    let preflight = await send({
      method: 'OPTIONS',
      path: '/mcp',
      headers: {
        origin: 'http://localhost:6274',
        'access-control-request-method': 'POST',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], 'http://localhost:6274');

    let agent = await mcpInitialize();
    assert.equal(agent.status, 200);
    assert.equal(agent.headers['access-control-allow-origin'], undefined, 'no CORS for clients without an Origin');
    let inspector = await mcpInitialize({ origin: 'http://localhost:6274' });
    assert.equal(inspector.status, 200);
    assert.equal(inspector.headers['access-control-allow-origin'], 'http://localhost:6274');

    assert.equal(await openSocket({ origin: `http://127.0.0.1:${port}` }), 'open');
    assert.equal(await openSocket({}), 'open');
  });
});
