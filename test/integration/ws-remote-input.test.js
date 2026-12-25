/**
 * Integration test: whatever a remote client sends on /ws/client, the backend goes on, the other clients keep their
 * requests and answers, and the log holds no message content.
 */
import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';

import { sleep, startBackendProcess, waitFor } from './support/backend-process.js';
import { startIsolatedWebServer } from './support/web-server.js';

const PRIVATE_TEXT = 'private-message-text';
// The header of a masked text frame that announces 2 ** 40 bytes.
const OVERSIZED_FRAME = Buffer.from([0x81, 0xff, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

/** @type {Awaited<ReturnType<typeof startIsolatedWebServer>>} */
let master;
/** @type {Set<WebSocket>} */
let sockets = new Set();

let remoteIds = () => [...master.proxyManager.servers.keys()].filter(name => name.startsWith('remote-'));
let ask = (id, method, timeout = 3000) => master.proxyManager.requestFromChild(id, method, {}, timeout);

async function open(port, route) {
  let socket = new WebSocket(`ws://127.0.0.1:${port}${route}`);
  sockets.add(socket);
  await once(socket, 'open');
  return socket;
}

/**
 * A client of the master that answers each request with what `answers` holds for its method; a missing method stays
 * unanswered.
 * @param {Record<string, any>} [answers]
 */
async function connect(answers = {}) {
  let known = new Set(remoteIds());
  let requests = [];
  let socket = new WebSocket(`ws://127.0.0.1:${master.port}/ws/client`);
  sockets.add(socket);
  socket.on('message', (data) => {
    let request = JSON.parse(data.toString());
    requests.push(request);
    if (Object.hasOwn(answers, request.method)) {
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: answers[request.method] }));
    }
  });
  await once(socket, 'open');
  let id = await waitFor(() => remoteIds().find(name => !known.has(name)), 3000, 'the registration of a client');
  return { socket, id, requests };
}

/** The lines the backend logged about a client while the test ran. */
function logOf(t) {
  let logged = t.mock.method(console, 'error', () => {});
  return id => logged.mock.calls.map(call => call.arguments.join(' ')).filter(line => line.includes(id));
}

/** The example tools an MCP client over HTTP sees. */
async function toolsOverHttp() {
  let session = {};
  let post = async (id, method, params) => {
    let response = await fetch(`${master.base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...session },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    let sessionId = response.headers.get('mcp-session-id');
    if (sessionId) session = { 'mcp-session-id': sessionId };
    let text = await response.text();
    return JSON.parse(text.startsWith('{') ? text : text.split('data: ').at(-1));
  };
  await post(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  let { result } = await post(2, 'tools/list', {});
  return result.tools.map(tool => tool.name).filter(name => name.startsWith('example'));
}

before(async () => {
  master = await startIsolatedWebServer();
});

afterEach(async () => {
  for (let socket of sockets) socket.terminate();
  sockets.clear();
  await waitFor(() => remoteIds().length === 0, 3000, 'the end of every client');
});

after(() => master?.stop());

describe('input of a remote client', () => {
  it('does not end the backend process, neither broken text nor a broken frame', async (t) => {
    let backend = await startBackendProcess();
    t.after(() => backend.stop());
    let text = await open(backend.port, '/ws/client');
    text.send(`{${PRIVATE_TEXT}`);
    let frame = await open(backend.port, '/ws/client');
    /** @type {any} */ (frame)._socket.write(OVERSIZED_FRAME);
    await once(frame, 'close');
    await sleep(300);
    assert.ok(backend.running(), 'the backend ended');
    assert.equal((await fetch(`${backend.base}/api/health`)).status, 200);
    assert.match(backend.output(), /remote-\w+: ignored a message that is not a JSON object/);
    assert.ok(!backend.output().includes(PRIVATE_TEXT), 'the log holds no message content');
  });

  it('is ignored when it is no JSON object: the client stays connected, with one line in the log', async (t) => {
    let log = logOf(t);
    let { socket, id } = await connect({ 'example/ask': { answer: 'still here' } });
    let heard = [];
    let listener = name => heard.push(name);
    master.proxyManager.addMultiplexerCallback(listener);
    t.after(() => master.proxyManager.removeMultiplexerCallback(listener));
    let inputs = [
      `{${PRIVATE_TEXT}`,
      'null',
      '7',
      JSON.stringify(PRIVATE_TEXT),
      JSON.stringify([{ jsonrpc: '2.0', method: PRIVATE_TEXT }]),
      '',
      Buffer.from([0, 255, 254]),
      PRIVATE_TEXT.repeat(200_000),
      '['.repeat(200_000),
    ];
    for (let input of inputs) socket.send(input);
    assert.deepEqual(await ask(id, 'example/ask'), { answer: 'still here' });
    assert.deepEqual(heard, []);
    await sleep(100);
    assert.equal(socket.readyState, WebSocket.OPEN);
    let lines = log(id);
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.match(lines[0], /not a JSON object/);
    assert.ok(!lines[0].includes(PRIVATE_TEXT));
  });

  it('may make a listener throw, and its next answer still arrives', async (t) => {
    let log = logOf(t);
    let { socket, id } = await connect({ 'example/ask': { answer: 'next' } });
    let listener = (name, message) => {
      if (message.method === 'example/fail') throw new Error(message.params.text);
    };
    master.proxyManager.addMultiplexerCallback(listener);
    t.after(() => master.proxyManager.removeMultiplexerCallback(listener));
    let failing = JSON.stringify({ jsonrpc: '2.0', method: 'example/fail', params: { text: PRIVATE_TEXT } });
    for (let count = 0; count < 5; count += 1) socket.send(failing);
    assert.deepEqual(await ask(id, 'example/ask'), { answer: 'next' });
    let lines = log(id);
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.ok(!lines[0].includes(PRIVATE_TEXT));
  });

  it('answers no request the master sent to another client', async () => {
    let asked = await connect();
    let other = await connect();
    let answer = ask(asked.id, 'example/ask');
    let request = await waitFor(() => asked.requests.find(entry => entry.method === 'example/ask'), 3000, 'the request');
    other.socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: 'forged' }));
    await sleep(100);
    asked.socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: 'genuine' }));
    assert.equal(await answer, 'genuine');
  });

  it('answers no tool call an IDE sent to another client', async () => {
    let asked = await connect({ 'tools/list': { tools: [{ name: 'example_tool' }] } });
    let other = await connect({ 'tools/list': { tools: [] } });
    let ide = await open(master.port, '/mcp-ws');
    let answers = [];
    ide.on('message', (data) => {
      let message = JSON.parse(data.toString());
      if (message.id === 'ide-call') answers.push(message);
    });
    ide.send(JSON.stringify({
      jsonrpc: '2.0',
      id: 'ide-call',
      method: 'tools/call',
      params: { name: 'call_tool', arguments: { name: 'example_tool', arguments: {} } },
    }));
    let request = await waitFor(() => asked.requests.find(entry => entry.method === 'tools/call'), 8000, 'the tool call');
    other.socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: 'forged' }));
    await sleep(100);
    asked.socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: 'genuine' }));
    await waitFor(() => answers.length > 0, 3000, 'the answer of the tool call');
    assert.deepEqual(answers.map(message => message.result), ['genuine']);
  });

  it('hides no tool of another client with a malformed tool list', async () => {
    await connect({ 'tools/list': { tools: 5 } });
    await connect({ 'tools/list': { tools: [null, { name: 5 }, { name: 'example_bad', description: 5 }] } });
    await connect({ 'tools/list': { tools: [{ name: 'example_tool', description: 'An example.' }] } });
    assert.deepEqual(await toolsOverHttp(), ['example_tool']);

    let ide = await open(master.port, '/mcp-ws');
    let answer = new Promise(resolve => ide.on('message', (data) => {
      let message = JSON.parse(data.toString());
      if (message.id === 'search') resolve(message.result);
    }));
    ide.send(JSON.stringify({
      jsonrpc: '2.0',
      id: 'search',
      method: 'tools/call',
      params: { name: 'discover_tools', arguments: { query: 'example' } },
    }));
    let { tools } = JSON.parse((await answer).content[0].text);
    assert.deepEqual(tools.map(tool => tool.name), ['example_tool']);
  });
});

describe('a request to a remote client that disconnects', () => {
  it('is rejected at once, and a request to another client goes on', async () => {
    let leaving = await connect();
    let staying = await connect();
    let lost = ask(leaving.id, 'example/ask', 60_000);
    let kept = ask(staying.id, 'example/ask', 60_000);
    let request = await waitFor(() => staying.requests.find(entry => entry.method === 'example/ask'), 3000, 'the request');
    let started = Date.now();
    leaving.socket.terminate();
    await assert.rejects(Promise.race([
      lost,
      sleep(3000).then(() => 'still waiting'),
    ]), { code: 'server_not_running', message: /its client disconnected/ });
    assert.ok(Date.now() - started < 3000);
    staying.socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: 'kept' }));
    assert.equal(await kept, 'kept');
  });
});
