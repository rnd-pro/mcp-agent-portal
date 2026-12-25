/**
 * Integration test: a request whose target or Host header is no URL, and a refused upgrade whose client is gone, are
 * answered or dropped, and the server goes on.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { Duplex } from 'node:stream';

import { startIsolatedWebServer } from './support/web-server.js';

/** @type {Awaited<ReturnType<typeof startIsolatedWebServer>>} */
let portal;

before(async () => {
  portal = await startIsolatedWebServer();
});

after(() => portal?.stop());

/** Send a request as it is and return the first line of the answer. */
async function statusLine(target, headers) {
  let socket = net.connect(portal.port, '127.0.0.1');
  try {
    socket.write([`GET ${target} HTTP/1.1`, ...headers, '', ''].join('\r\n'));
    let [chunk] = await once(socket, 'data', { signal: AbortSignal.timeout(3000) });
    return chunk.toString().split('\r\n')[0];
  } finally {
    socket.destroy();
  }
}

async function assertServing() {
  assert.equal((await fetch(`${portal.base}/api/health`)).status, 200);
}

const UPGRADE = [
  'Host: localhost',
  'Connection: Upgrade',
  'Upgrade: websocket',
  'Sec-WebSocket-Version: 13',
  'Sec-WebSocket-Key: ZXhhbXBsZS1rZXktMTIzNA==',
];

describe('a request target that is no URL', () => {
  for (let target of ['//', 'http://[']) {
    it(`"${target}" is answered with 400`, async () => {
      assert.equal(await statusLine(target, ['Host: localhost']), 'HTTP/1.1 400 Bad Request');
      await assertServing();
    });

    it(`"${target}" is refused as an upgrade`, async () => {
      assert.equal(await statusLine(target, UPGRADE), 'HTTP/1.1 400 Bad Request');
      await assertServing();
    });
  }
});

it('the MCP endpoint does not read its address from a malformed Host header', async () => {
  assert.equal(await statusLine('/mcp', ['Host: [']), 'HTTP/1.1 200 OK');
  await assertServing();
});

it('a refused upgrade survives a client that is gone', async () => {
  let failed = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  let written = '';
  let socket = new Duplex({
    read() {},
    write(chunk, encoding, done) {
      written += chunk;
      done(failed);
    },
  });
  portal.server.emit('upgrade', {
    url: '/ws/chat',
    method: 'GET',
    headers: { host: 'localhost', origin: 'https://example.com' },
    socket: { remoteAddress: '127.0.0.1' },
  }, socket, Buffer.alloc(0));
  if (!socket.closed) await new Promise(resolve => socket.on('close', resolve));
  assert.match(written, /^HTTP\/1\.1 403 Forbidden/);
  await assertServing();
});
