// The gateway listens on every interface but serves this machine only. Uses its own state folder and a free port.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { isLoopbackAddress } from '../../src/node/server/loopback-address.js';

const HTTP_REQUEST = 'GET / HTTP/1.1\r\nHost: portal.local\r\nConnection: close\r\n\r\n';
const DEAD_ROUTE_REQUEST = HTTP_REQUEST.replace('GET / ', 'GET /dead-project/ ');
const UPGRADE_REQUEST = 'GET /ws HTTP/1.1\r\nHost: portal.local\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n';
const OTHER_MACHINE = '192.168.1.20';

let stateDir;
let savedStateDir;
let backend;
let gateway;
let port;
let spawned = [];
let backendCalls = [];
let realSpawn = childProcess.spawn;
/** Address reported for the next connections; null keeps the real one. */
let reportedAddress = null;

function listen(server, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}

/** Sends raw bytes and resolves with everything the gateway answered until the connection ended. */
function send(bytes, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    let answer = '';
    let socket = net.connect({ host, port }, () => socket.write(bytes));
    socket.setTimeout(3000, () => socket.destroy(new Error('the gateway kept the connection open')));
    socket.on('data', chunk => {
      answer += chunk;
    });
    socket.on('error', error => (['ECONNRESET', 'EPIPE'].includes(error.code) ? resolve(answer) : reject(error)));
    socket.on('close', () => resolve(answer));
  });
}

before(async () => {
  childProcess.spawn = (...args) => {
    spawned.push(args);
    return { unref() {} };
  };
  syncBuiltinESMExports();
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-gateway-remote-'));
  savedStateDir = process.env.PORTAL_LOCAL_GATEWAY_DIR;
  process.env.PORTAL_LOCAL_GATEWAY_DIR = stateDir;
  backend = http.createServer((req, res) => {
    backendCalls.push('http');
    res.end('from the backend');
  });
  backend.on('upgrade', (req, socket) => {
    backendCalls.push('upgrade');
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  let backendPort = await listen(backend, '127.0.0.1');
  fs.writeFileSync(path.join(stateDir, 'services.json'), JSON.stringify({
    'portal.local': {
      name: 'mcp-agent-portal',
      routes: {
        '/agent-portal': { port: backendPort, pid: process.pid },
        '/dead-project': { port: 1, pid: 99999999, projectPath: path.join(stateDir, 'dead-project') },
      },
    },
  }));
  let { createGatewayServer } = await import(`../../src/node/server/local-gateway.js?test=remote-${process.pid}`);
  gateway = createGatewayServer();
  // Stands in for a connection from another machine; set before the gateway's own connection listeners run.
  gateway.prependListener('connection', socket => {
    if (reportedAddress !== null) Object.defineProperty(socket, 'remoteAddress', { value: reportedAddress.value });
  });
  port = await listen(gateway, '::');
});

after(async () => {
  childProcess.spawn = realSpawn;
  syncBuiltinESMExports();
  if (savedStateDir === undefined) delete process.env.PORTAL_LOCAL_GATEWAY_DIR;
  else process.env.PORTAL_LOCAL_GATEWAY_DIR = savedStateDir;
  for (let server of [gateway, backend]) {
    server?.closeAllConnections();
    await new Promise(resolve => (server ? server.close(resolve) : resolve()));
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(() => {
  spawned = [];
  backendCalls = [];
  reportedAddress = null;
});

describe('the local gateway', () => {
  for (let host of ['127.0.0.1', '::1']) {
    it(`serves requests and upgrades from ${host}`, async () => {
      assert.match(await send(HTTP_REQUEST, host), /from the backend/);
      assert.match(await send(UPGRADE_REQUEST, host), /^HTTP\/1\.1 101/);
      assert.deepEqual(backendCalls, ['http', 'upgrade']);
    });
  }

  for (let value of [OTHER_MACHINE, `::ffff:${OTHER_MACHINE}`, 'fe80::1', undefined]) {
    it(`gives no answer to ${value ?? 'a socket without an address'} and starts no backend`, async () => {
      reportedAddress = { value };
      for (let request of [HTTP_REQUEST, UPGRADE_REQUEST, DEAD_ROUTE_REQUEST]) assert.equal(await send(request), '');
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(backendCalls, []);
      assert.deepEqual(spawned, []);
    });
  }

  it('gives no answer on a network address of this machine', async (t) => {
    let address = Object.values(os.networkInterfaces()).flat().find(item => item.family === 'IPv4' && !item.internal)?.address;
    if (!address) return t.skip('this machine has no network address');
    for (let request of [HTTP_REQUEST, UPGRADE_REQUEST]) assert.equal(await send(request, address), '');
    assert.deepEqual(backendCalls, []);
  });

  it('starts the backend of a dead route for a local request', async () => {
    assert.match(await send(DEAD_ROUTE_REQUEST), /Backend restarting/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(spawned.length, 1);
  });
});

it('only loopback addresses count as this machine', () => {
  for (let address of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopbackAddress(address), true, address);
  for (let address of ['192.168.1.20', '::ffff:10.0.0.1', '::', '127.0.0.1.example', '1127.0.0.1', '', undefined]) {
    assert.equal(isLoopbackAddress(address), false, String(address));
  }
});
