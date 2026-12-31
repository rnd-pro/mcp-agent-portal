/**
 * Integration test: the chat limit rules on a real portal server, over the real chat WebSocket, the HTTP chat run
 * route, the HTTP and state WebSocket state commits. Agent Pool is stubbed at the proxy seam, so the test sees every
 * cancel and delegation the portal would send. An agent run holds a minted task secret; the owner page, an unknown
 * secret and an unidentified program are covered too. Uses its own state directory and ephemeral port.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

import { TaskSecretStore, _resetTaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';

const TEST_ENV_KEYS = [
  'PORTAL_LOCAL_GATEWAY_DIR',
  'PORTAL_CONFIG_PATH',
  'PORTAL_CHATS_DIR',
  'PORTAL_STATE_DIR',
  'PORTAL_STATE_PATH',
  'PORTAL_WAL_PATH',
  'AGENT_POOL_LEDGER_DIR',
  'AGENT_PORTAL_MEMORY_ROOT',
];
const PROMPT_MARKER = 'PROMPT-MARKER-5521';
const NEW_TASK = '5a1f0c3e-7d22-4b8a-9c11-0e6f2a7b9d40';

let stateDir;
let originalEnv;
let server;
let proxyManager;
let stateGraphModule;
let port;
let agentSecret;
let minted;
let calls;
let restoreProxy;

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
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function agentHeaders(secret) {
  return { 'x-agent-portal-task-secret': secret, 'content-type': 'application/json' };
}

function ownerWsHeaders() {
  return { origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' };
}

function graph() {
  return stateGraphModule.getStateGraph();
}

function journal() {
  return Object.values(graph().get('workflowTransitions') ?? {})
    .filter(event => event.eventType === 'caller.action')
    .map(event => event.sideEffects[0]);
}

function limitRows() {
  return journal().filter(item => item.action === 'settings.limits');
}

function snapshotOf(statePath) {
  return JSON.stringify(graph().get(statePath) ?? null);
}

const REPLY_DEADLINE_MS = 15000;
const QUIET_WINDOW_MS = 500;

function describeReceived(messages) {
  return messages.map(item => item.method ?? `id ${item.id}`).join(', ') || 'nothing';
}

/**
 * Open a socket, send one frame and resolve with the messages received once the awaited answer has arrived and a quiet
 * window has passed, so a late extra message is still seen. A missing answer rejects at the deadline with what was
 * awaited, what arrived and the calls made; a socket error or a close before the answer rejects too.
 * @returns {Promise<object[]>}
 */
function exchange(target, headers, frame, { label, awaited, isReady = () => true, quietMs = QUIET_WINDOW_MS }) {
  return new Promise((resolve, reject) => {
    let socket = new WebSocket(`ws://127.0.0.1:${port}${target}`, { headers });
    let messages = [];
    let settled = false;
    let deadline;
    let poll;
    let quiet = null;
    let finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearInterval(poll);
      clearTimeout(quiet);
      socket.close();
      if (error) reject(error);
      else resolve(messages);
    };
    let check = () => {
      if (settled || quiet || !isReady(messages)) return;
      clearTimeout(deadline);
      clearInterval(poll);
      quiet = setTimeout(() => finish(null), quietMs);
    };
    let failure = detail => new Error(`${label}: ${detail}; received ${describeReceived(messages)}; calls ${JSON.stringify(calls)}`);
    deadline = setTimeout(() => finish(failure(`did not get ${awaited} within ${REPLY_DEADLINE_MS} ms`)), REPLY_DEADLINE_MS);
    socket.on('message', (raw) => {
      messages.push(JSON.parse(raw.toString()));
      check();
    });
    socket.on('error', error => finish(error));
    socket.on('close', () => {
      check();
      if (!quiet) finish(failure(`connection closed before ${awaited}`));
    });
    socket.on('open', () => {
      socket.send(frame);
      poll = setInterval(check, 10);
      check();
    });
  });
}

/**
 * Send one chat command. With expectError the reply waits for a chat.error; with expectCalls it waits until the stub
 * has recorded those calls. Either way a quiet window follows, so a late error or extra call is still seen.
 * @returns {Promise<object[]>}
 */
function chatCommand(headers, method, params, { expectError = false, expectCalls = [] } = {}) {
  return exchange('/ws/chat', headers, JSON.stringify({ method, params }), {
    label: `chat ${method}`,
    awaited: expectError ? 'a chat.error' : `calls ${JSON.stringify(expectCalls)}`,
    isReady: messages => (!expectError || messages.some(item => item.method === 'chat.error'))
      && calls.length >= expectCalls.length,
  });
}

/**
 * Commit ops over the state WebSocket and resolve with the id-carrying replies once the reply with id 1 arrives.
 * @returns {Promise<object[]>}
 */
function stateCommit(headers, ops) {
  return exchange('/ws/state', headers, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'commit', params: { ops, source: 'agent' } }), {
    label: 'state commit',
    awaited: 'the reply with id 1',
    isReady: messages => messages.some(item => item.id === 1),
    quietMs: 0,
  }).then(messages => messages.filter(item => item.id !== undefined));
}

function stubAgentPool() {
  calls = [];
  let original = proxyManager.requestFromChild;
  proxyManager.requestFromChild = async (serverName, method, params) => {
    calls.push(params?.name);
    if (params?.name === 'delegate_task') {
      return { isError: false, content: [{ type: 'text', text: `Started ${NEW_TASK}` }], structuredContent: { taskId: NEW_TASK } };
    }
    return { isError: false, content: [{ type: 'text', text: 'ok' }] };
  };
  restoreProxy = () => {
    proxyManager.requestFromChild = original;
  };
}

function makeChat({ approval_mode = null, resource_group = null, pendingTaskId = null, projectId = null } = {}) {
  let { id } = graph().createChat({ name: 'limit chat', agent: 'implementer', approval_mode, resource_group, projectId }, 'test');
  if (pendingTaskId) graph().updateChatTask(id, pendingTaskId);
  return id;
}

function setTaskRecord(taskId, value) {
  graph().commit([{ op: 'merge', path: `tasks/${taskId}`, value }], 'test');
}

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caller-chat-limits-server-'));
  originalEnv = Object.fromEntries(TEST_ENV_KEYS.map(key => [key, process.env[key]]));
  process.env.PORTAL_LOCAL_GATEWAY_DIR = path.join(stateDir, 'local-gateway');
  process.env.PORTAL_CONFIG_PATH = path.join(stateDir, 'agent-portal.json');
  process.env.PORTAL_CHATS_DIR = path.join(stateDir, 'agent-portal-chats');
  process.env.PORTAL_STATE_DIR = stateDir;
  process.env.PORTAL_STATE_PATH = path.join(stateDir, 'agent-portal-state.json');
  process.env.PORTAL_WAL_PATH = path.join(stateDir, 'agent-portal.wal');
  process.env.AGENT_POOL_LEDGER_DIR = stateDir;
  _resetTaskSecretStore();
  let store = new TaskSecretStore({ dir: stateDir });
  agentSecret = store.mint({ taskId: 'task-agent', serverAssignedSlug: 'implementer' }).secret;
  minted = {
    noRecord: store.mint({ taskId: 'task-norec', serverAssignedSlug: 'implementer' }).secret,
    unknownMode: store.mint({ taskId: 'task-unknown-mode', serverAssignedSlug: 'implementer' }).secret,
    yoloRecord: store.mint({ taskId: 'task-yolo', serverAssignedSlug: 'implementer' }).secret,
  };
  let projectRoot = path.join(stateDir, 'project');
  fs.mkdirSync(projectRoot, { recursive: true });
  let { startWebServer } = await import('../../src/node/server/web-server.js');
  stateGraphModule = await import('../../src/node/state-graph.js');
  ({ server, proxyManager } = startWebServer(projectRoot));
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  port = server.address().port;
  stubAgentPool();
  setTaskRecord('task-agent', { approvalMode: 'plan', resourceGroup: null });
  setTaskRecord('task-unknown-mode', { approvalMode: 'unknown', resourceGroup: null });
  setTaskRecord('task-yolo', { approvalMode: 'yolo', resourceGroup: null });
});

beforeEach(() => {
  calls.length = 0;
});

after(async () => {
  restoreProxy?.();
  proxyManager?.stopAll();
  if (server?.listening) {
    let closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
  let sg = stateGraphModule?.getStateGraph();
  if (sg) {
    await sg.flushChatWrites();
    sg.flush();
  }
  _resetTaskSecretStore();
  for (let key of TEST_ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('a plan-limited agent run cannot restart a chat with a wider mode or group', () => {
  it('refuses a chat restart over the WebSocket: no cancel, no delegation, record unchanged, one row', async () => {
    let chatId = makeChat({ approval_mode: 'plan', pendingTaskId: 'task-agent' });
    let before = snapshotOf(`chats/${chatId}`);
    let rows = limitRows().length;
    let chats = Object.keys(graph().get('chats') ?? {}).length;
    let messages = await chatCommand(agentHeaders(agentSecret), 'chat.restart', {
      chatId,
      taskId: 'task-agent',
      prompt: PROMPT_MARKER,
      approval_mode: 'yolo',
      resource_group: 'maximum',
    }, { expectError: true });
    assert.equal(messages[0]?.method, 'chat.error', JSON.stringify(messages));
    assert.deepEqual(calls, []);
    assert.equal(snapshotOf(`chats/${chatId}`), before);
    assert.equal(Object.keys(graph().get('chats') ?? {}).length, chats);
    let added = limitRows().slice(rows);
    assert.deepEqual(added.map(item => [item.target, item.result, item.reason]), [[`chat:${chatId}`, 'refused', 'approval_mode']]);
    assert.equal(JSON.stringify(added).includes(PROMPT_MARKER), false);
    assert.equal(JSON.stringify(added).includes(agentSecret), false);
  });

  it('refuses a restart without a chat id: no project, no chat, no cancel, one row', async () => {
    let projects = Object.keys(graph().get('projects') ?? {}).length;
    let chats = Object.keys(graph().get('chats') ?? {}).length;
    let rows = limitRows().length;
    let messages = await chatCommand(agentHeaders(agentSecret), 'chat.restart', {
      prompt: PROMPT_MARKER,
      cwd: path.join(stateDir, 'unregistered-project'),
      approval_mode: 'yolo',
    }, { expectError: true });
    assert.equal(messages[0]?.method, 'chat.error', JSON.stringify(messages));
    assert.deepEqual(calls, []);
    assert.equal(Object.keys(graph().get('projects') ?? {}).length, projects);
    assert.equal(Object.keys(graph().get('chats') ?? {}).length, chats);
    let added = limitRows().slice(rows);
    assert.deepEqual(added.map(item => [item.target, item.result]), [['chat:new', 'refused']]);
  });

  it('lets an in-limit restart cancel and then start, in that order', async () => {
    let chatId = makeChat({ approval_mode: 'plan', pendingTaskId: 'task-agent' });
    let rows = limitRows().length;
    let messages = await chatCommand(agentHeaders(agentSecret), 'chat.restart', {
      chatId,
      taskId: 'task-agent',
      prompt: 'in-limit prompt',
      approval_mode: 'plan',
    }, { expectCalls: ['cancel_task', 'delegate_task'] });
    assert.equal(messages.some(item => item.method === 'chat.error'), false, JSON.stringify(messages));
    assert.deepEqual(calls, ['cancel_task', 'delegate_task']);
    assert.equal(limitRows().length, rows);
  });

  it('lets an owner page restart with yolo, cancel first and then start', async () => {
    let chatId = makeChat({ approval_mode: 'yolo', pendingTaskId: 'task-owner' });
    let messages = await chatCommand(ownerWsHeaders(), 'chat.restart', {
      chatId,
      taskId: 'task-owner',
      prompt: 'owner prompt',
      approval_mode: 'yolo',
    }, { expectCalls: ['cancel_task', 'delegate_task'] });
    assert.equal(messages.some(item => item.method === 'chat.error'), false, JSON.stringify(messages));
    assert.deepEqual(calls, ['cancel_task', 'delegate_task']);
  });
});

describe('the chat run route gate refuses an agent run without same-origin provenance and journals it', () => {
  it('answers 403 with no cancel and one refused chat.run row, and no prompt or secret in it', async () => {
    let chatId = makeChat({ approval_mode: 'plan', pendingTaskId: 'task-agent' });
    let before = snapshotOf(`chats/${chatId}`);
    let rows = journal().length;
    let response = await send({
      method: 'POST',
      path: '/api/chats/run',
      headers: agentHeaders(agentSecret),
      body: JSON.stringify({
        requestId: `${Date.now()}-gate-probe`,
        action: 'restart',
        params: { chatId, taskId: 'task-agent', prompt: PROMPT_MARKER, approval_mode: 'yolo' },
      }),
    });
    assert.equal(response.status, 403, response.text);
    assert.deepEqual(calls, []);
    assert.equal(snapshotOf(`chats/${chatId}`), before);
    let added = journal().slice(rows);
    assert.deepEqual(added.map(item => [item.action, item.result, item.caller.type]), [['chat.run', 'refused', 'agent_run']]);
    assert.equal(JSON.stringify(added).includes(PROMPT_MARKER), false);
    assert.equal(JSON.stringify(added).includes(agentSecret), false);
  });
});

describe('a run cannot raise its limit through the chat it is pointed at', () => {
  it('refuses a yolo send and a yolo restart on a plan chat that the run did not create', async () => {
    let chatId = makeChat({ approval_mode: 'plan', pendingTaskId: null });
    let messages = await chatCommand(agentHeaders(agentSecret), 'chat.send', { chatId, prompt: 'x', approval_mode: 'yolo' }, { expectError: true });
    assert.equal(messages[0]?.method, 'chat.error', JSON.stringify(messages));
    let restart = await chatCommand(agentHeaders(agentSecret), 'chat.restart', { chatId, taskId: 'task-agent', prompt: 'x', approval_mode: 'yolo' }, { expectError: true });
    assert.equal(restart[0]?.method, 'chat.error', JSON.stringify(restart));
    assert.deepEqual(calls, []);
  });

  it('residual by decision: a send without a mode into a yolo chat runs with that chat\'s own mode', async () => {
    let chatId = makeChat({ approval_mode: 'yolo', pendingTaskId: null });
    let messages = await chatCommand(agentHeaders(agentSecret), 'chat.send', { chatId, prompt: 'x' }, { expectCalls: ['delegate_task'] });
    assert.equal(messages.some(item => item.method === 'chat.error'), false, JSON.stringify(messages));
    assert.deepEqual(calls, ['delegate_task']);
  });

  it('refuses a state commit that moves pendingTaskId onto a yolo chat, over HTTP and the state WebSocket', async () => {
    let chatId = makeChat({ approval_mode: 'yolo' });
    let ops = [{ op: 'set', path: `chats/${chatId}/pendingTaskId`, value: 'task-agent' }];
    let before = snapshotOf(`chats/${chatId}`);
    let response = await send({ method: 'POST', path: '/api/state/commit', headers: agentHeaders(agentSecret), body: JSON.stringify({ ops }) });
    assert.equal(response.status, 403, response.text);
    let messages = await stateCommit(agentHeaders(agentSecret), ops);
    assert.equal(messages[0]?.error?.code, -32003, JSON.stringify(messages));
    assert.equal(snapshotOf(`chats/${chatId}`), before);
  });
});

describe('an agent run cannot write chat limit fields or task records through raw state', () => {
  it('refuses each limit-shaped write over HTTP and the state WebSocket and leaves the state unchanged', async () => {
    let chatId = makeChat({ approval_mode: 'plan', resource_group: null });
    let cases = [
      [{ op: 'set', path: `chats/${chatId}/approval_mode`, value: 'yolo' }, `chats/${chatId}`],
      [{ op: 'set', path: `chats/${chatId}`, value: { approval_mode: 'yolo' } }, `chats/${chatId}`],
      [{ op: 'merge', path: 'chats', value: { [chatId]: { resource_group: 'maximum' } } }, `chats/${chatId}`],
      [{ op: 'delete', path: `chats/${chatId}/resource_group` }, `chats/${chatId}`],
      [{ op: 'merge', path: 'tasks/task-agent', value: { approvalMode: 'yolo' } }, 'tasks/task-agent'],
    ];
    for (let [op, watched] of cases) {
      let before = snapshotOf(watched);
      let response = await send({ method: 'POST', path: '/api/state/commit', headers: agentHeaders(agentSecret), body: JSON.stringify({ ops: [op] }) });
      assert.equal(response.status, 403, `${op.path} http: ${response.text}`);
      let messages = await stateCommit(agentHeaders(agentSecret), [op]);
      assert.equal(messages[0]?.error?.code, -32003, `${op.path} ws ${JSON.stringify(messages)}`);
      assert.equal(snapshotOf(watched), before, op.path);
    }
    assert.equal(graph().get(`chats/${chatId}/approval_mode`), 'plan');
  });

  it('lets an agent run write an unrelated chat field over HTTP', async () => {
    let chatId = makeChat({ approval_mode: 'plan' });
    let response = await send({
      method: 'POST',
      path: '/api/state/commit',
      headers: agentHeaders(agentSecret),
      body: JSON.stringify({ ops: [{ op: 'set', path: `chats/${chatId}/name`, value: 'renamed by run' }] }),
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(graph().get(`chats/${chatId}/name`), 'renamed by run');
  });

  it('lets the owner page write a chat limit field over HTTP', async () => {
    let chatId = makeChat({ approval_mode: 'plan' });
    let response = await send({
      method: 'POST',
      path: '/api/state/commit',
      headers: { origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ ops: [{ op: 'set', path: `chats/${chatId}/approval_mode`, value: 'auto_edit' }] }),
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(graph().get(`chats/${chatId}/approval_mode`), 'auto_edit');
  });
});

describe('the baseline comes only from the verified task record', () => {
  it('refuses a raise above plan for a run whose task has no record', async () => {
    let chatId = makeChat({ approval_mode: 'plan' });
    let messages = await chatCommand(agentHeaders(minted.noRecord), 'chat.send', { chatId, prompt: 'x', approval_mode: 'yolo' }, { expectError: true });
    assert.equal(messages[0]?.method, 'chat.error', JSON.stringify(messages));
    assert.deepEqual(calls, []);
  });

  it('refuses a raise above plan for a run whose task records an unknown mode', async () => {
    let chatId = makeChat({ approval_mode: 'plan' });
    let messages = await chatCommand(agentHeaders(minted.unknownMode), 'chat.send', { chatId, prompt: 'x', approval_mode: 'auto_edit' }, { expectError: true });
    assert.equal(messages[0]?.method, 'chat.error', JSON.stringify(messages));
    assert.deepEqual(calls, []);
  });

  it('passes an omitted value and a plan value for a run with no record', async () => {
    let chatId = makeChat({ approval_mode: 'plan' });
    let messages = await chatCommand(agentHeaders(minted.noRecord), 'chat.send', { chatId, prompt: 'x', approval_mode: 'plan' }, { expectCalls: ['delegate_task'] });
    assert.equal(messages.some(item => item.method === 'chat.error'), false, JSON.stringify(messages));
    assert.deepEqual(calls, ['delegate_task']);
  });

  it('passes a value within the policy ceiling for a run whose record is yolo', async () => {
    let chatId = makeChat({ approval_mode: 'plan' });
    let messages = await chatCommand(agentHeaders(minted.yoloRecord), 'chat.send', { chatId, prompt: 'x', approval_mode: 'auto_edit' }, { expectCalls: ['delegate_task'] });
    assert.equal(messages.some(item => item.method === 'chat.error'), false, JSON.stringify(messages));
  });
});

describe('a missing or unidentified caller keeps today\'s rights', () => {
  it('lets an unidentified program restart a chat with yolo, as before', async () => {
    let chatId = makeChat({ approval_mode: 'plan', pendingTaskId: 'task-unidentified' });
    let messages = await chatCommand({}, 'chat.restart', { chatId, taskId: 'task-unidentified', prompt: 'x', approval_mode: 'yolo' }, { expectCalls: ['cancel_task', 'delegate_task'] });
    assert.equal(messages.some(item => item.method === 'chat.error'), false, JSON.stringify(messages));
    assert.deepEqual(calls, ['cancel_task', 'delegate_task']);
  });
});
