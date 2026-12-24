import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.writes = [];
    this.destroyed = false;
    this.ended = false;
  }

  write(data) {
    this.writes.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
  }

  destroy() {
    this.destroyed = true;
  }

  end() {
    this.ended = true;
  }
}

class FakeStream extends EventEmitter {
  constructor() {
    super();
    this.writes = [];
  }

  write(data) {
    this.writes.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
  }
}

function closeFrame() {
  return Buffer.from([0x88, 0x00]);
}

function textFrame(data) {
  let payload = Buffer.from(data, 'utf8');
  if (payload.length >= 126) {
    throw new Error('test textFrame only supports short payloads');
  }
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
}

function framedMessage(message) {
  let payload = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([
    Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`),
    payload,
  ]);
}

function parseClientTextFrame(frame) {
  let payloadLength = frame[1] & 0x7f;
  let offset = 2;
  if (payloadLength === 126) {
    payloadLength = frame.readUInt16BE(2);
    offset = 4;
  } else if (payloadLength === 127) {
    payloadLength = Number(frame.readBigUInt64BE(2));
    offset = 10;
  }
  let mask = frame.slice(offset, offset + 4);
  let payload = frame.slice(offset + 4, offset + 4 + payloadLength);
  let unmasked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) {
    unmasked[i] = payload[i] ^ mask[i % 4];
  }
  return JSON.parse(unmasked.toString('utf8'));
}

function parseFramedStdout(writes) {
  let output = Buffer.concat(writes).toString('utf8');
  let headerEnd = output.indexOf('\r\n\r\n');
  assert.notEqual(headerEnd, -1);
  let header = output.slice(0, headerEnd);
  let length = Number(header.match(/Content-Length:\s*(\d+)/i)?.[1]);
  let body = output.slice(headerEnd + 4, headerEnd + 4 + length);
  return JSON.parse(body);
}

function createProxyHarness(mod, options = {}) {
  let { buffered = [], ...proxyOptions } = options;
  let stdin = new FakeStream();
  let stdout = new FakeStream();
  let sockets = [];
  let connectionOptions = [];
  let timers = [];
  let exits = [];
  let proxy = mod.startStdioProxy(12345, buffered, {
    stdin,
    stdout,
    exit: code => exits.push(code),
    createConnection: (socketOptions, onConnect) => {
      let socket = new FakeSocket();
      connectionOptions.push(socketOptions);
      sockets.push(socket);
      queueMicrotask(onConnect);
      return socket;
    },
    randomBytes: size => Buffer.alloc(size, 1),
    setTimeout: fn => {
      timers.push(fn);
      return fn;
    },
    clearTimeout: fn => {
      let index = timers.indexOf(fn);
      if (index !== -1) timers.splice(index, 1);
    },
    logger: { error() {}, warn() {} },
    retryBaseMs: 1,
    retryMaxMs: 1,
    ...proxyOptions,
  });
  return { stdin, stdout, sockets, connectionOptions, timers, exits, proxy };
}

describe('backend lifecycle', () => {
  it('writes the installed package version to backend port files', async () => {
    let tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-backend-home-'));
    let tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-backend-project-'));
    let originalHome = process.env.HOME;
    process.env.HOME = tmpHome;

    try {
      let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}`);
      mod.writePortFile(tmpProject, 12345);

      let portFile = path.join(tmpHome, '.local-gateway', 'backends', 'portal.json');
      let data = JSON.parse(fs.readFileSync(portFile, 'utf8'));
      let pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
      let projectName = path.basename(tmpProject);

      assert.equal(data.version, pkg.version);
      assert.notEqual(data.version, '0.0.0');
      assert.equal(data.name, projectName);
      assert.equal(data.projectName, projectName);
      mod.removePortFile(tmpProject);
    } finally {
      process.env.HOME = originalHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpProject, { recursive: true, force: true });
    }
  });

  it('keeps backend port files when pid probes return EPERM', async () => {
    let tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-backend-eperm-home-'));
    let tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-backend-eperm-project-'));
    let originalHome = process.env.HOME;
    let originalKill = process.kill;
    process.env.HOME = tmpHome;
    process.kill = () => {
      let error = new Error('operation not permitted');
      error.code = 'EPERM';
      throw error;
    };

    try {
      let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-eperm`);
      mod.writePortFile(tmpProject, 12345);

      let backends = mod.listBackends();

      assert.equal(backends.length, 1);
      assert.equal(backends[0].port, 12345);
      assert.equal(backends[0].project, path.resolve(tmpProject));
    } finally {
      process.kill = originalKill;
      process.env.HOME = originalHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpProject, { recursive: true, force: true });
    }
  });

  it('serializes backend startup with the shared state lock', async () => {
    let tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-backend-lock-home-'));
    let tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-backend-lock-project-'));
    let originalHome = process.env.HOME;
    process.env.HOME = tmpHome;

    try {
      let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-lock`);
      let releaseFirst = await mod.acquireBackendLock(tmpProject, {
        timeoutMs: 500,
        staleMs: 10000,
        retryMs: 10,
      });
      let secondResolved = false;
      let second = mod.acquireBackendLock(tmpProject, {
        timeoutMs: 1000,
        staleMs: 10000,
        retryMs: 10,
      }).then((releaseSecond) => {
        secondResolved = true;
        return releaseSecond;
      });

      await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(secondResolved, false);

      releaseFirst();
      let releaseSecond = await second;
      assert.equal(secondResolved, true);
      releaseSecond();
    } finally {
      process.env.HOME = originalHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpProject, { recursive: true, force: true });
    }
  });

  it('does not steal a fresh backend lock before the owner file is written', async () => {
    let tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-backend-fresh-lock-home-'));
    let tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-backend-fresh-lock-project-'));
    let originalHome = process.env.HOME;
    process.env.HOME = tmpHome;

    try {
      // The spawn lock is a single global path shared across all project roots.
      let lockDir = path.join(tmpHome, '.local-gateway', 'backends', 'portal-state.lock');
      fs.mkdirSync(lockDir, { recursive: true });
      let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-fresh-lock`);
      let secondResolved = false;
      let second = mod.acquireBackendLock(tmpProject, {
        timeoutMs: 1000,
        staleMs: 10000,
        retryMs: 10,
      }).then((releaseSecond) => {
        secondResolved = true;
        return releaseSecond;
      });

      await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(secondResolved, false);

      fs.rmSync(lockDir, { recursive: true, force: true });
      let releaseSecond = await second;
      assert.equal(secondResolved, true);
      releaseSecond();
    } finally {
      process.env.HOME = originalHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpProject, { recursive: true, force: true });
    }
  });

  it('resolves the same global port file for any project root', async () => {
    let tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-backend-global-home-'));
    let projectA = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-backend-global-a-'));
    let projectB = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-backend-global-b-'));
    let originalHome = process.env.HOME;
    process.env.HOME = tmpHome;

    try {
      let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-global-port`);
      mod.writePortFile(projectA, 12345);

      let backends = mod.listBackends();
      assert.equal(backends.length, 1);
      assert.equal(backends[0].port, 12345);

      let portFile = path.join(tmpHome, '.local-gateway', 'backends', 'portal.json');
      let writtenForA = JSON.parse(fs.readFileSync(portFile, 'utf8'));
      assert.equal(writtenForA.project, path.resolve(projectA));

      mod.writePortFile(projectB, 23456);
      let writtenForB = JSON.parse(fs.readFileSync(portFile, 'utf8'));
      assert.equal(writtenForB.port, 23456);
      assert.equal(writtenForB.project, path.resolve(projectB));

      assert.equal(mod.listBackends().length, 1);
      mod.removePortFile(projectB);
    } finally {
      process.env.HOME = originalHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(projectA, { recursive: true, force: true });
      fs.rmSync(projectB, { recursive: true, force: true });
    }
  });

  it('discovers a backend registered by one root from ensureBackend of another root', async () => {
    let tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-backend-discover-home-'));
    let projectA = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-backend-discover-a-'));
    let projectB = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-backend-discover-b-'));
    let originalHome = process.env.HOME;
    process.env.HOME = tmpHome;

    let server = net.createServer(socket => socket.destroy());
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    let livePort = server.address().port;

    try {
      let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-discover`);
      mod.writePortFile(projectA, livePort);

      let resolvedPort = await mod.ensureBackend(projectB);

      assert.equal(resolvedPort, livePort);
      assert.equal(mod.listBackends().length, 1);
      mod.removePortFile(projectA);
    } finally {
      await new Promise(resolve => server.close(resolve));
      process.env.HOME = originalHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(projectA, { recursive: true, force: true });
      fs.rmSync(projectB, { recursive: true, force: true });
    }
  });

  it('reconnects after a backend websocket closes after handshake', async () => {
    let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-reconnect`);
    let harness = createProxyHarness(mod);

    await Promise.resolve();
    assert.equal(harness.sockets.length, 1);
    harness.sockets[0].emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'));
    harness.sockets[0].emit('close');

    assert.deepEqual(harness.exits, []);
    assert.equal(harness.timers.length, 1);

    harness.timers.shift()();
    await Promise.resolve();
    assert.equal(harness.sockets.length, 2);
    assert.deepEqual(harness.exits, []);

    harness.proxy.stop();
  });

  it('reconnects on websocket close frames instead of exiting', async () => {
    let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-close-frame`);
    let harness = createProxyHarness(mod);

    await Promise.resolve();
    harness.sockets[0].emit('data', Buffer.concat([
      Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'),
      closeFrame(),
    ]));

    assert.deepEqual(harness.exits, []);
    assert.equal(harness.timers.length, 1);

    harness.timers.shift()();
    await Promise.resolve();
    assert.equal(harness.sockets.length, 2);

    harness.proxy.stop();
  });

  it('exits after max retries before the first websocket handshake', async () => {
    let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-startup-retries`);
    let harness = createProxyHarness(mod, { maxRetries: 2 });

    await Promise.resolve();
    harness.sockets[0].emit('close');
    assert.equal(harness.timers.length, 1);

    harness.timers.shift()();
    await Promise.resolve();
    harness.sockets[1].emit('close');
    assert.equal(harness.timers.length, 1);

    harness.timers.shift()();
    await Promise.resolve();
    harness.sockets[2].emit('close');

    assert.deepEqual(harness.exits, [1]);
  });

  it('keeps retrying before the first websocket handshake when startup persistence is enabled', async () => {
    let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-startup-persistent`);
    let harness = createProxyHarness(mod, { maxRetries: 2, persistentStartupRetry: true });

    await Promise.resolve();

    for (let i = 0; i < 5; i++) {
      harness.sockets.at(-1).emit('close');
      assert.equal(harness.timers.length, 1);
      harness.timers.shift()();
      await Promise.resolve();
    }

    assert.equal(harness.sockets.length, 6);
    assert.deepEqual(harness.exits, []);

    harness.proxy.stop();
  });

  it('keeps retrying after max retries once a websocket handshake previously succeeded', async () => {
    let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-post-connect-retries`);
    let harness = createProxyHarness(mod, { maxRetries: 2 });

    await Promise.resolve();
    harness.sockets[0].emit(
      'data',
      Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'),
    );

    for (let i = 0; i < 5; i++) {
      harness.sockets.at(-1).emit('close');
      assert.equal(harness.timers.length, 1);
      harness.timers.shift()();
      await Promise.resolve();
    }

    assert.equal(harness.sockets.length, 6);
    assert.deepEqual(harness.exits, []);

    harness.proxy.stop();
  });

  it('rediscovers the backend port before retrying after a connected backend restarts', async () => {
    let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-rediscover-port`);
    let resolvedPorts = [];
    let harness = createProxyHarness(mod, {
      resolvePort: async (state) => {
        resolvedPorts.push(state);
        return 23456;
      },
    });

    await Promise.resolve();
    assert.equal(harness.connectionOptions[0].port, 12345);
    harness.sockets[0].emit(
      'data',
      Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'),
    );
    harness.sockets[0].emit('close');

    assert.equal(harness.timers.length, 1);
    harness.timers.shift()();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(harness.sockets.length, 2);
    assert.equal(harness.connectionOptions[1].port, 23456);
    assert.equal(resolvedPorts[0].reason, 'socket-closed-after-connect');
    assert.equal(resolvedPorts[0].port, 12345);
    assert.equal(resolvedPorts[0].initialPort, 12345);
    assert.equal(resolvedPorts[0].everConnected, true);
    assert.deepEqual(harness.exits, []);

    harness.proxy.stop();
  });

  it('queues stdin messages while disconnected and flushes after reconnect', async () => {
    let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-queue`);
    let harness = createProxyHarness(mod);

    await Promise.resolve();
    harness.sockets[0].emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'));
    harness.sockets[0].emit('close');
    harness.stdin.emit('data', Buffer.from('{"jsonrpc":"2.0","method":"tools/list","id":1}\n'));

    assert.equal(harness.timers.length, 2);
    harness.timers.shift()();
    await Promise.resolve();
    harness.sockets[1].emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'));

    assert.equal(harness.sockets[1].writes.length, 2);
    assert.deepEqual(harness.exits, []);

    harness.proxy.stop();
  });

  it('forwards buffered framed initialize messages and keeps framed output', async () => {
    let mod = await import(
      `../../src/node/server/backend-lifecycle.js?test=${Date.now()}-framed-init`
    );
    let initialize = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        roots: [{ uri: 'file:///tmp/portal-framed-root' }],
        clientInfo: { name: 'codex-managed', version: 'test' },
      },
    };
    let harness = createProxyHarness(mod, {
      buffered: [framedMessage(initialize)],
    });

    await Promise.resolve();
    harness.sockets[0].emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'));

    assert.equal(harness.sockets[0].writes.length, 2);
    assert.deepEqual(parseClientTextFrame(harness.sockets[0].writes[1]), initialize);

    let response = {
      jsonrpc: '2.0',
      id: 1,
      result: { serverInfo: { name: 'mcp-agent-portal' } },
    };
    harness.sockets[0].emit('data', textFrame(JSON.stringify(response)));

    assert.deepEqual(parseFramedStdout(harness.stdout.writes), response);
    assert.deepEqual(harness.exits, []);

    harness.proxy.stop();
  });

  it('replays MCP session bootstrap after reconnect without duplicating initialize output', async () => {
    let mod = await import(
      `../../src/node/server/backend-lifecycle.js?test=${Date.now()}-replay-bootstrap`
    );
    let initialize = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        roots: [{ uri: 'file:///tmp/portal-replay-root' }],
        clientInfo: { name: 'codex-managed', version: 'test' },
      },
    };
    let initialized = {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    };
    let harness = createProxyHarness(mod, {
      buffered: [framedMessage(initialize), framedMessage(initialized)],
    });

    await Promise.resolve();
    harness.sockets[0].emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'));

    assert.equal(harness.sockets[0].writes.length, 3);
    assert.deepEqual(parseClientTextFrame(harness.sockets[0].writes[1]), initialize);
    assert.deepEqual(parseClientTextFrame(harness.sockets[0].writes[2]), initialized);

    let response = {
      jsonrpc: '2.0',
      id: 1,
      result: { serverInfo: { name: 'mcp-agent-portal' } },
    };
    harness.sockets[0].emit('data', textFrame(JSON.stringify(response)));
    assert.deepEqual(parseFramedStdout(harness.stdout.writes), response);
    let outputCount = harness.stdout.writes.length;

    harness.sockets[0].emit('data', closeFrame());
    while (harness.timers.length && harness.sockets.length < 2) {
      harness.timers.shift()();
      await Promise.resolve();
    }
    assert.equal(harness.sockets.length, 2);
    harness.sockets[1].emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'));

    assert.equal(harness.sockets[1].writes.length, 3);
    assert.deepEqual(parseClientTextFrame(harness.sockets[1].writes[1]), initialize);
    assert.deepEqual(parseClientTextFrame(harness.sockets[1].writes[2]), initialized);

    harness.sockets[1].emit('data', textFrame(JSON.stringify(response)));
    assert.equal(harness.stdout.writes.length, outputCount);
    assert.deepEqual(harness.exits, []);

    harness.proxy.stop();
  });

  it('delivers replayed initialize response when the first response was not sent before reconnect', async () => {
    let mod = await import(
      `../../src/node/server/backend-lifecycle.js?test=${Date.now()}-replay-response`
    );
    let initialize = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        roots: [{ uri: 'file:///tmp/portal-replay-root' }],
        clientInfo: { name: 'codex-managed', version: 'test' },
      },
    };
    let initialized = {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    };
    let harness = createProxyHarness(mod, {
      buffered: [framedMessage(initialize), framedMessage(initialized)],
    });

    await Promise.resolve();
    harness.sockets[0].emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'));
    assert.equal(harness.sockets[0].writes.length, 3);
    assert.equal(harness.stdout.writes.length, 0);

    harness.sockets[0].emit('data', closeFrame());
    while (harness.timers.length && harness.sockets.length < 2) {
      harness.timers.shift()();
      await Promise.resolve();
    }

    assert.equal(harness.sockets.length, 2);
    harness.sockets[1].emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'));

    assert.equal(harness.sockets[1].writes.length, 3);
    assert.deepEqual(parseClientTextFrame(harness.sockets[1].writes[1]), initialize);
    assert.deepEqual(parseClientTextFrame(harness.sockets[1].writes[2]), initialized);

    let response = {
      jsonrpc: '2.0',
      id: 1,
      result: { serverInfo: { name: 'mcp-agent-portal' } },
    };
    harness.sockets[1].emit('data', textFrame(JSON.stringify(response)));

    assert.deepEqual(parseFramedStdout(harness.stdout.writes), response);
    assert.equal(harness.stdout.writes.length, 2);
    assert.deepEqual(harness.exits, []);

    harness.proxy.stop();
  });

  it('returns a JSON-RPC error when queued request waits too long disconnected', async () => {
    let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-queue-timeout`);
    let harness = createProxyHarness(mod, { queuedMessageTimeoutMs: 1 });

    await Promise.resolve();
    harness.sockets[0].emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'));
    harness.sockets[0].emit('close');
    harness.stdin.emit('data', Buffer.from('{"jsonrpc":"2.0","method":"tools/list","id":7}\n'));

    assert.equal(harness.timers.length, 2);
    harness.timers.at(-1)();

    let response = JSON.parse(Buffer.concat(harness.stdout.writes).toString('utf8').trim());
    assert.equal(response.id, 7);
    assert.equal(response.error.code, -32000);
    assert.match(response.error.message, /Agent Portal proxy is disconnected/);

    harness.proxy.stop();
  });

  it('preserves queued framed stdin messages across post-connect reconnect storms', async () => {
    let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-framed-queue`);
    let harness = createProxyHarness(mod, { maxRetries: 1 });

    await Promise.resolve();
    harness.sockets[0].emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'));
    harness.sockets[0].emit('close');
    harness.stdin.emit('data', Buffer.from('Content-Length: 39\r\n\r\n{"jsonrpc":"2.0","method":"tools/list"}'));

    harness.timers.shift()();
    await Promise.resolve();
    harness.sockets[1].emit('close');
    harness.timers.shift()();
    await Promise.resolve();
    harness.sockets[2].emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'));

    assert.equal(harness.sockets[2].writes.length, 2);
    assert.deepEqual(harness.exits, []);

    harness.proxy.stop();
  });

  it('still exits cleanly when stdin ends', async () => {
    let mod = await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-stdin-end`);
    let harness = createProxyHarness(mod);

    await Promise.resolve();
    harness.stdin.emit('end');

    assert.deepEqual(harness.exits, [0]);
    assert.equal(harness.sockets[0].ended, true);
  });
});

describe('stdio proxy task secret header', () => {
  let mod;
  const key = Buffer.alloc(16, 1).toString('base64');
  const plainHandshake = `GET /mcp-ws HTTP/1.1\r\nHost: 127.0.0.1:12345\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`;

  it('keeps the handshake byte-identical when no task secret is set', async () => {
    mod ??= await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-no-secret`);
    let harness = createProxyHarness(mod, { env: {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(harness.sockets[0].writes.map(String).join(''), plainHandshake);
    harness.proxy.stop();
  });

  it('sends the secret header on connect and again after a reconnect', async () => {
    mod ??= await import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-secret`);
    let secretHeader = 'X-Agent-Portal-Task-Secret: test-secret-value\r\n';
    let harness = createProxyHarness(mod, { env: { AGENT_PORTAL_TASK_SECRET: 'test-secret-value' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(harness.sockets[0].writes.map(String).join(''), plainHandshake.replace('\r\n\r\n', `\r\n${secretHeader}\r\n`));
    harness.sockets[0].emit('close');
    harness.timers.shift()();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(harness.sockets.length, 2);
    assert.ok(harness.sockets[1].writes.map(String).join('').includes(secretHeader));
    harness.proxy.stop();
  });

  it('refuses a secret with control characters without printing it', () => {
    mod ??= null;
    return import(`../../src/node/server/backend-lifecycle.js?test=${Date.now()}-control`).then(lifecycle => {
      assert.throws(
        () => lifecycle.startStdioProxy(12345, [], {
          stdin: new FakeStream(),
          stdout: new FakeStream(),
          exit: () => {},
          env: { AGENT_PORTAL_TASK_SECRET: 'ok\r\nX-Injected: 1' },
        }),
        error => /control characters/.test(error.message) && !error.message.includes('X-Injected'),
      );
    });
  });
});
