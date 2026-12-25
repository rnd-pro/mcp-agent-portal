/**
 * Integration test: distributed mode. Remote nodes connect to a master over /ws/client and serve its requests like a
 * child MCP server.
 */
import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';

import { sleep, startBackendProcess, waitFor } from './support/backend-process.js';
import { startIsolatedWebServer } from './support/web-server.js';

/** @type {Awaited<ReturnType<typeof startIsolatedWebServer>>} */
let master;
/** @type {Set<WebSocket>} */
let clients = new Set();

let remoteIds = () => [...master.proxyManager.servers.keys()].filter(name => name.startsWith('remote-'));

async function openClient(port) {
  let socket = new WebSocket(`ws://127.0.0.1:${port}/ws/client`);
  clients.add(socket);
  await once(socket, 'open');
  return socket;
}

/** Connect to the master and return the socket with the name the master gave it. */
async function connect() {
  let known = new Set(remoteIds());
  let socket = await openClient(master.port);
  let id = await waitFor(() => remoteIds().find(name => !known.has(name)), 3000, 'the registration of a client');
  return { socket, id };
}

/** Let a client answer each request with its own label and the method it was asked for. */
function answerAs(socket, label) {
  socket.on('message', (data) => {
    let { id, method } = JSON.parse(data.toString());
    socket.send(JSON.stringify({ jsonrpc: '2.0', id, result: { label, method } }));
  });
}

before(async () => {
  master = await startIsolatedWebServer();
});

after(() => master?.stop());

describe('remote clients of a master', () => {
  afterEach(async () => {
    for (let socket of clients) socket.terminate();
    clients.clear();
    await waitFor(() => remoteIds().length === 0, 3000, 'the end of every client');
  });

  it('sends a request to the named client only and returns its answer', async () => {
    let nodes = [];
    for (let label of ['one', 'two', 'three']) {
      let node = await connect();
      answerAs(node.socket, label);
      nodes.push({ ...node, label });
    }
    assert.equal(new Set(nodes.map(node => node.id)).size, 3);
    let answers = await Promise.all(nodes.map(({ id, label }) => (
      master.proxyManager.requestFromChild(id, `example/${label}`, {})
    )));
    assert.deepEqual(answers, nodes.map(({ label }) => ({ label, method: `example/${label}` })));
  });

  it('hands every message of a client to the listeners, in order and under the name of the client', async (t) => {
    let { socket, id } = await connect();
    let received = [];
    let listener = (name, message) => {
      if (message.method === 'example/burst') received.push([name, message.params.index]);
    };
    master.proxyManager.addMultiplexerCallback(listener);
    t.after(() => master.proxyManager.removeMultiplexerCallback(listener));

    let sent = Array.from({ length: 100 }, (_, index) => index);
    for (let index of sent) {
      socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'example/burst', params: { index } }));
    }
    await waitFor(() => received.length >= sent.length, 3000, 'the messages of the client');
    assert.deepEqual(received, sent.map(index => [id, index]));
  });

  it('forgets each client that disconnects and refuses a request to it', async () => {
    let nodes = [];
    for (let index = 0; index < 10; index += 1) nodes.push(await connect());
    let staying = nodes.pop();
    for (let { socket } of nodes) socket.close();
    await waitFor(() => remoteIds().length === 1, 3000, 'the end of the closed clients');
    assert.deepEqual(remoteIds(), [staying.id]);
    let listed = (await (await fetch(`${master.base}/api/instances`)).json()).map(entry => entry.name);
    assert.deepEqual(listed.filter(name => name.startsWith('remote-')), [staying.id]);
    await assert.rejects(master.proxyManager.requestFromChild(nodes[0].id, 'example/late', {}), /not running/);
  });

  it('survives a client message that is not JSON', {
    todo: 'the backend ends: the error handler of a remote client reads an undefined variable',
  }, async (t) => {
    let backend = await startBackendProcess();
    t.after(() => backend.stop());
    let socket = await openClient(backend.port);
    socket.send('{not json');
    await sleep(500);
    assert.ok(backend.running(), 'the backend ended');
    assert.equal((await fetch(`${backend.base}/api/health`)).status, 200);
  });
});

describe('a Portal started with --connect', () => {
  /** @type {Awaited<ReturnType<typeof startBackendProcess>>} */
  let node;
  let call = (name, args, timeout) => {
    let [id] = remoteIds();
    return master.proxyManager.requestFromChild(id, 'tools/call', { name, arguments: args }, timeout);
  };

  before(async () => {
    node = await startBackendProcess({ args: ['--connect', `ws://127.0.0.1:${master.port}/ws/client`] });
    await waitFor(() => remoteIds().length === 1, 10_000, 'the connected Portal');
  });

  after(() => node?.stop());

  it('shows the master the tools of its own servers', async () => {
    let [id] = remoteIds();
    let { tools } = await master.proxyManager.requestFromChild(id, 'tools/list', {});
    assert.ok(tools.some(tool => tool.name === 'call_tool'));
    let found = await waitFor(async () => {
      let answer = JSON.parse((await call('discover_tools', {})).content[0].text);
      return answer.tools?.find(tool => tool.name === 'get_skeleton');
    }, 15_000, 'the tools of the connected Portal');
    assert.equal(found.server, 'project-graph');
  });

  it('runs a tool of its own servers for the master', {
    todo: 'the answer never arrives: the node passes its listener to startAllServers, which takes none',
  }, async () => {
    let answer = await call('call_tool', { name: 'get_skeleton', arguments: { path: node.project } }, 5000);
    assert.ok(answer.content?.[0]?.text);
  });
});
