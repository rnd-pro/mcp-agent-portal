/**
 * Integration test: an error on any WebSocket the backend accepts or opens stays with that connection. The process goes
 * on, the connection is cleaned up, and the log gets one line without message content.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';

import { startWSClient } from '../../src/node/discovery/ws-client.js';
import { createPortalMux } from '../../src/node/proxy/portal-mux.js';
import { createServerDemoMode } from '../../src/node/server/demo-mode.js';
import { waitFor } from './support/backend-process.js';
import { startIsolatedWebServer } from './support/web-server.js';

const PRIVATE_TEXT = 'private-message-text';
const LOST = 'further problems of this connection are not logged';

/** @type {Awaited<ReturnType<typeof startIsolatedWebServer>>} */
let portal;
let callbacksAtStart;

/** The lines about lost connections the backend logs from now on. */
function logOf(t) {
  let logged = t.mock.method(console, 'error', () => {});
  return () => logged.mock.calls.map(call => call.arguments.map(String).join(' '))
    .filter(line => line.includes(LOST) || line.includes(PRIVATE_TEXT));
}

/** Connect to a route and return both ends of the connection. */
async function connect(t, url) {
  /** @type {WebSocket[]} */
  let accepted = [];
  let upgrade = WebSocketServer.prototype.handleUpgrade;
  let mocked = t.mock.method(WebSocketServer.prototype, 'handleUpgrade', function (req, socket, head, done) {
    return upgrade.call(this, req, socket, head, (ws, ...rest) => {
      accepted.push(ws);
      done(ws, ...rest);
    });
  });
  let client = new WebSocket(url);
  t.after(() => client.terminate());
  await once(client, 'open');
  mocked.mock.restore();
  assert.equal(accepted.length, 1);
  return { client, socket: accepted[0] };
}

/** Emit an error on one end of a connection, twice, and wait until the other end is closed. */
async function breakSocket(socket, otherEnd) {
  assert.ok(socket.listenerCount('error') > 0, 'the socket has an error listener');
  for (let i = 0; i < 2; i++) {
    socket.emit('error', Object.assign(new Error(PRIVATE_TEXT), { code: 'EXAMPLE_CODE' }));
  }
  await waitFor(() => otherEnd.readyState === WebSocket.CLOSED, 3000, 'the close');
}

async function listen(t, upgrade) {
  let server = http.createServer();
  server.on('upgrade', upgrade);
  await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => server.close());
  return `ws://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
}

before(async () => {
  portal = await startIsolatedWebServer();
  portal.proxyManager.servers.set('example', { args: [], agents: 0 });
  callbacksAtStart = portal.proxyManager.multiplexerCallbacks.size;
});

after(() => portal?.stop());

/** @type {Record<string, { label: string, holds: (socket: any) => boolean, malformed?: boolean }>} */
const ROUTES = {
  '/ws/chat': {
    label: '[ChatWS] client',
    holds: socket => portal.proxyManager.chatWsServer.chatSubscriptions.get('example-task')?.has(socket) ?? false,
    malformed: true,
  },
  '/ws/state': {
    label: '[StateWS] client',
    holds: socket => socket.readyState === WebSocket.OPEN,
    malformed: true,
  },
  '/example/ws/monitor': {
    label: '[mcp-proxy] monitor',
    holds: socket => portal.proxyManager.monitors.has(socket),
  },
  '/mcp-ws': {
    label: '[multiplexer] client',
    holds: socket => portal.proxyManager.mcpClients.has(socket) || portal.proxyManager.multiplexerCallbacks.size > callbacksAtStart,
    malformed: true,
  },
  '/ws/client': {
    label: '[mcp-proxy] remote-',
    holds: () => [...portal.proxyManager.servers.keys()].some(name => name.startsWith('remote-')),
    malformed: true,
  },
};

describe('an error on a socket the backend accepted', () => {
  for (let [route, { label, holds, malformed }] of Object.entries(ROUTES)) {
    it(`${route} closes and cleans up its connection only`, async (t) => {
      let lines = logOf(t);
      let { client, socket } = await connect(t, `ws://127.0.0.1:${portal.port}${route}`);
      portal.proxyManager.chatWsServer.chatSubscriptions.set('example-task', new Set([socket]));
      assert.ok(holds(socket), 'the connection is registered');
      await breakSocket(socket, client);
      await waitFor(() => !holds(socket), 3000, 'the clean-up');
      assert.deepEqual(lines(), [lines()[0]], 'one line');
      assert.ok(lines()[0].startsWith(label) && lines()[0].includes('connection error (EXAMPLE_CODE)'), lines()[0]);
      assert.equal((await fetch(`${portal.base}/api/health`)).ok, true);
    });

    if (!malformed) continue;
    it(`${route} logs malformed messages once and without their text`, async (t) => {
      let lines = logOf(t);
      let { client, socket } = await connect(t, `ws://127.0.0.1:${portal.port}${route}`);
      let received = 0;
      socket.on('message', () => received++);
      for (let text of [PRIVATE_TEXT, `{"${PRIVATE_TEXT}`, 'null']) client.send(text);
      await waitFor(() => received === 3, 3000, 'the messages');
      assert.equal(lines().length, 1, lines().join('\n'));
      assert.ok(lines()[0].startsWith(label) && !lines()[0].includes(PRIVATE_TEXT), lines()[0]);
      assert.equal(socket.readyState, WebSocket.OPEN);
    });
  }

  it('the page stream ends its connection only', async (t) => {
    let lines = logOf(t);
    let mux = createPortalMux({ graph: new EventEmitter(), proxy: {}, identityFor: () => 'window', sources: {} });
    t.after(() => mux.close());
    let { client, socket } = await connect(t, await listen(t, mux.upgrade));
    await breakSocket(socket, client);
    await waitFor(() => mux.stats().connections === 0, 3000, 'the clean-up');
    assert.deepEqual(lines(), [`[portal-mux] client: connection error (EXAMPLE_CODE); ${LOST}`]);
  });

  it('the demo mode ends its connection only', async (t) => {
    let lines = logOf(t);
    let demo = createServerDemoMode({ projectRoot: process.cwd(), env: { AGENT_PORTAL_DEMO_MODE: '1' } });
    let { client, socket } = await connect(t, `${await listen(t, demo.handleUpgrade)}/ws/chat`);
    await breakSocket(socket, client);
    assert.deepEqual(lines(), [`[demo] client: connection error (EXAMPLE_CODE); ${LOST}`]);
  });
});

describe('the socket the backend opens to a master', () => {
  it('logs a malformed message and an error once, without their text, and closes', async (t) => {
    let lines = logOf(t);
    let own = new Set();
    let on = WebSocket.prototype.on;
    t.mock.method(WebSocket.prototype, 'on', function (...args) {
      own.add(this);
      return on.apply(this, args);
    });
    let sockets = new WebSocketServer({ noServer: true });
    let master;
    let url = await listen(t, (req, socket, head) => sockets.handleUpgrade(req, socket, head, (ws) => {
      master = ws;
    }));
    startWSClient(url, { startAllServers() {} });
    let [socket] = own;
    // The client connects again after a close; the test ends before that.
    let [reconnect] = socket.listeners('close').filter(listener => listener.toString().includes('startWSClient'));
    socket.off('close', reconnect);
    t.after(() => socket.terminate());
    await waitFor(() => master, 3000, 'the connection');
    let received = once(socket, 'message');
    master.send(PRIVATE_TEXT);
    await received;
    await breakSocket(socket, master);
    assert.deepEqual(lines(), [`🔴 [WSClient] master: ignored a message that is not a JSON object; ${LOST}`]);
  });
});
