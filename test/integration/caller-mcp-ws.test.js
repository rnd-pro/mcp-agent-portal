/**
 * Integration test: the MCP WebSocket (/mcp-ws) and the stdio proxy that connects to it carry the same caller rules as
 * the HTTP gateway. A socket that presents a task secret resolves the caller on every tools/call and routes it through
 * the guarded router; a socket without the header is the owner IDE and keeps today's paths. Uses its own state
 * directory and ephemeral port; Agent Pool is stubbed at the proxy seam.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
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
const PROMPT_MARKER = 'MCP-WS-PROMPT-MARKER-7310';
const SECRET_HEADER = 'x-agent-portal-task-secret';

let stateDir;
let originalEnv;
let server;
let proxyManager;
let stateGraphModule;
let port;
let agentSecret;
let revokedSecret;
let calls;
let restoreProxy;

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

function chatCount() {
  return Object.keys(graph().get('chats') ?? {}).length;
}

function makeChat({ approval_mode = null, resource_group = null, projectId = null } = {}) {
  let { id } = graph().createChat({ name: 'mcp ws chat', agent: 'implementer', approval_mode, resource_group, projectId }, 'test');
  return id;
}

/**
 * Open /mcp-ws with the given headers and send JSON-RPC requests over it.
 * @returns {Promise<{request: Function, call: Function, close: Function}>}
 */
function mcpSocket(headers = {}) {
  return new Promise((resolve, reject) => {
    let socket = new WebSocket(`ws://127.0.0.1:${port}/mcp-ws`, { headers });
    let pending = new Map();
    let nextId = 1;
    socket.on('message', (raw) => {
      let msg = JSON.parse(raw.toString());
      let waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      waiter(msg);
    });
    socket.on('error', reject);
    function request(method, params) {
      let id = nextId++;
      return new Promise((done, fail) => {
        let timer = setTimeout(() => fail(new Error(`no answer to ${method}`)), 5000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          done(msg);
        });
        socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      });
    }
    socket.on('open', () => resolve({
      request,
      call: (name, args = {}) => request('tools/call', { name, arguments: args }),
      close: () => socket.close(),
    }));
  });
}

async function withSocket(headers, fn) {
  let socket = await mcpSocket(headers);
  try {
    return await fn(socket);
  } finally {
    socket.close();
  }
}

function stubAgentPool() {
  calls = [];
  let original = proxyManager.requestFromChild;
  proxyManager.requestFromChild = async (serverName, method, params) => {
    calls.push(params?.name);
    if (params?.name === 'delegate_task') {
      return { isError: false, content: [{ type: 'text', text: 'Started task' }], structuredContent: { taskId: 'task-new' } };
    }
    return { isError: false, content: [{ type: 'text', text: 'ok' }] };
  };
  restoreProxy = () => {
    proxyManager.requestFromChild = original;
  };
}

function agentHeaders(secret = agentSecret) {
  return { [SECRET_HEADER]: secret };
}

function textOf(response) {
  return (response?.result?.content ?? []).map(item => item.text ?? '').join('\n');
}

function isRefused(response) {
  return response?.result?.isError === true;
}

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

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caller-mcp-ws-'));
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
  agentSecret = store.mint({ taskId: 'task-ws-agent', serverAssignedSlug: 'implementer' }).secret;
  revokedSecret = store.mint({ taskId: 'task-ws-revoked', serverAssignedSlug: 'implementer' }).secret;
  let projectRoot = path.join(stateDir, 'project');
  fs.mkdirSync(projectRoot, { recursive: true });
  let { startWebServer } = await import('../../src/node/server/web-server.js');
  stateGraphModule = await import('../../src/node/state-graph.js');
  ({ server, proxyManager } = startWebServer(projectRoot));
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  port = server.address().port;
  stubAgentPool();
  graph().commit([{ op: 'merge', path: 'tasks/task-ws-agent', value: { approvalMode: 'plan', resourceGroup: null } }], 'test');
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

describe('an agent run that presents its secret on /mcp-ws is limited like an agent run on HTTP', () => {
  it('refuses update_chat, create_chat and resume_chat with yolo: stored mode kept, no chat, no delegation', async () => {
    let chatId = makeChat({ approval_mode: 'plan' });
    let before = JSON.stringify(graph().getChat(chatId));
    let chats = chatCount();
    let rows = limitRows().length;
    await withSocket(agentHeaders(), async (socket) => {
      let update = await socket.call('update_chat', { chatId, approval_mode: 'yolo' });
      assert.equal(isRefused(update), true, JSON.stringify(update));
      let created = await socket.call('create_chat', { name: 'escalated', approval_mode: 'yolo' });
      assert.equal(isRefused(created), true, JSON.stringify(created));
      let resumed = await socket.call('resume_chat', { chatId, prompt: PROMPT_MARKER, approval_mode: 'yolo' });
      assert.equal(isRefused(resumed), true, JSON.stringify(resumed));
    });
    assert.equal(JSON.stringify(graph().getChat(chatId)), before);
    assert.equal(chatCount(), chats);
    assert.equal(calls.includes('delegate_task'), false);
    let added = limitRows().slice(rows);
    assert.deepEqual(added.map(item => item.result), ['refused', 'refused', 'refused']);
    assert.deepEqual(added.map(item => item.caller.type), ['agent_run', 'agent_run', 'agent_run']);
    assert.equal(JSON.stringify(added).includes(PROMPT_MARKER), false);
    assert.equal(JSON.stringify(added).includes(agentSecret), false);
  });

  it('accepts values within its limits on the same socket and journals a guarded child tool as agent_run', async () => {
    let chatId = makeChat({ approval_mode: 'plan' });
    let rows = limitRows().length;
    await withSocket(agentHeaders(), async (socket) => {
      let update = await socket.call('update_chat', { chatId, approval_mode: 'plan' });
      assert.equal(isRefused(update), false, JSON.stringify(update));
      assert.equal(graph().getChat(chatId).approval_mode, 'plan');
      let group = await socket.call('call_tool', { name: 'create_group', arguments: { name: 'x' } });
      assert.equal(isRefused(group), true, JSON.stringify(group));
    });
    let added = limitRows().slice(rows);
    assert.deepEqual(added.map(item => [item.caller.type, item.result]), [['agent_run', 'refused']]);
    assert.equal(calls.includes('create_group'), false);
  });

  it('journals a workflow board settings change from an agent run on the socket as agent_run, and applies nothing', async () => {
    let rows = journal().length;
    await withSocket(agentHeaders(), async (socket) => {
      let response = await socket.call('workflow_board', { action: 'define_column', boardId: 'agent-workflow-default', columnId: 'r6-probe', title: 'Probe' });
      assert.equal(textOf(response).includes('pendingApproval'), true, JSON.stringify(response).slice(0, 300));
    });
    let added = journal().slice(rows).filter(item => item.action === 'settings.write');
    assert.deepEqual(added.map(item => [item.caller.type, item.target, item.result, item.reason]), [['agent_run', 'column:r6-probe', 'refused', 'pending_approval']]);
    assert.equal(JSON.stringify(graph().get('workflowBoards/agent-workflow-default/columns') ?? []).includes('r6-probe'), false);
  });

  it('reflects a revoked secret on the next call: the same socket becomes unidentified', async () => {
    let chatId = makeChat({ approval_mode: 'plan' });
    let store = new TaskSecretStore({ dir: stateDir });
    await withSocket(agentHeaders(revokedSecret), async (socket) => {
      let before = await socket.call('update_chat', { chatId, approval_mode: 'yolo' });
      assert.equal(isRefused(before), true, JSON.stringify(before));
      store.revoke(revokedSecret);
      let after = await socket.call('update_chat', { chatId, approval_mode: 'yolo' });
      assert.equal(isRefused(after), false, JSON.stringify(after));
    });
    assert.equal(graph().getChat(chatId).approval_mode, 'yolo');
  });

  it('treats an unknown secret as unidentified, and ignores identity claimed in clientInfo or arguments', async () => {
    let chatId = makeChat({ approval_mode: 'plan' });
    let rows = limitRows().length;
    await withSocket({ [SECRET_HEADER]: 'not-a-minted-secret' }, async (socket) => {
      let response = await socket.call('update_chat', { chatId, approval_mode: 'yolo' });
      assert.equal(isRefused(response), false, JSON.stringify(response));
    });
    assert.equal(graph().getChat(chatId).approval_mode, 'yolo');
    let otherChat = makeChat({ approval_mode: 'plan' });
    await withSocket({}, async (socket) => {
      await socket.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'implementer', agent: 'implementer', taskSecret: agentSecret },
      });
      let response = await socket.call('update_chat', {
        chatId: otherChat,
        approval_mode: 'yolo',
        taskSecret: agentSecret,
        agent_slug: 'implementer',
      });
      assert.equal(isRefused(response), false, JSON.stringify(response));
    });
    assert.equal(graph().getChat(otherChat).approval_mode, 'yolo');
    assert.equal(limitRows().slice(rows).length, 0);
  });
});

const LIMIT_VALUES = [false, 0, true, 1, [], {}, null, '', 'none', ' none '];
const LIMIT_FIELDS = [
  { wire: 'approval_mode', stored: 'plan', setup: { approval_mode: 'plan' } },
  { wire: 'resource_group', stored: null, setup: {} },
];

function httpUpdate(headers, body) {
  return send({
    method: 'POST',
    path: '/api/chats/update',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('an agent run cannot clear or widen a chat limit with a non-string value, on HTTP or /mcp-ws', () => {
  for (let field of LIMIT_FIELDS) {
    for (let value of LIMIT_VALUES) {
      let label = JSON.stringify(value);
      it(`${field.wire} = ${label}: both transports agree, the stored value stays for a refusal`, async () => {
        let httpChat = makeChat(field.setup);
        let wsChat = makeChat(field.setup);
        let httpResponse = await httpUpdate(agentHeaders(), { id: httpChat, [field.wire]: value });
        let wsResponse = await withSocket(agentHeaders(), socket => socket.call('update_chat', { chatId: wsChat, [field.wire]: value }));
        let httpRefused = httpResponse.status === 403;
        let wsRefused = isRefused(wsResponse);
        assert.equal(httpRefused, wsRefused, `HTTP ${httpResponse.status} ${httpResponse.text.slice(0, 200)} / WS ${JSON.stringify(wsResponse).slice(0, 200)}`);
        let nonString = value !== null && typeof value !== 'string';
        if (nonString) assert.equal(httpRefused, true, `${label} must be refused`);
        if (httpRefused) {
          assert.equal(graph().getChat(httpChat)[field.wire === 'approval_mode' ? 'approval_mode' : 'resource_group'], field.stored);
          assert.equal(graph().getChat(wsChat)[field.wire === 'approval_mode' ? 'approval_mode' : 'resource_group'], field.stored);
        }
      });
    }
  }
});

describe('the owner IDE socket without a secret keeps today\'s paths', () => {
  it('initializes with roots, lists tools and creates, updates and resumes chats with yolo', async () => {
    let projectDir = path.join(stateDir, 'owner-project');
    fs.mkdirSync(projectDir, { recursive: true });
    await withSocket({}, async (socket) => {
      let init = await socket.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: { roots: {} },
        clientInfo: { name: 'ide', version: '1' },
        roots: [{ uri: `file://${projectDir}`, name: 'owner-project' }],
      });
      assert.ok(init.result, JSON.stringify(init));
      let registered = await waitFor(() => Object.values(graph().get('projects') ?? {})
        .some(project => String(project?.path ?? '').endsWith('owner-project')) || null);
      assert.equal(registered, true, 'the IDE root must be registered as a project');
      let tools = await socket.request('tools/list', {});
      assert.ok(tools.result.tools.some(tool => tool.name === 'update_chat'));
      let created = await socket.call('create_chat', { name: 'owner chat', approval_mode: 'yolo' });
      assert.equal(isRefused(created), false, JSON.stringify(created));
      let chatId = JSON.parse(textOf(created)).chatId;
      let updated = await socket.call('update_chat', { chatId, approval_mode: 'yolo' });
      assert.equal(isRefused(updated), false, JSON.stringify(updated));
      let resumed = await socket.call('resume_chat', { chatId, prompt: 'owner prompt' });
      assert.equal(textOf(resumed).includes('may not set chat'), false, JSON.stringify(resumed));
    });
    assert.ok(calls.includes('delegate_task'));
  });
});

describe('the stdio proxy with the task secret in its environment', () => {
  it('sends the secret on connect, so update_chat yolo is refused on the stdio path', async () => {
    let chatId = makeChat({ approval_mode: 'plan' });
    let { startStdioProxy } = await import('../../src/node/server/backend-lifecycle.js');
    let stdin = new PassThrough();
    let stdout = new PassThrough();
    let lines = [];
    stdout.on('data', chunk => lines.push(...chunk.toString().split('\n').filter(Boolean)));
    let proxy = startStdioProxy(port, [], {
      stdin,
      stdout,
      exit: () => {},
      logger: { error() {}, warn() {}, info() {} },
      env: { AGENT_PORTAL_TASK_SECRET: agentSecret },
    });
    try {
      let request = { jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'update_chat', arguments: { chatId, approval_mode: 'yolo' } } };
      stdin.write(`${JSON.stringify(request)}\n`);
      let answer = await waitFor(() => lines.map(line => JSON.parse(line)).find(msg => msg.id === 77));
      assert.equal(answer.result.isError, true, JSON.stringify(answer));
      assert.equal(graph().getChat(chatId).approval_mode, 'plan');
    } finally {
      proxy.stop();
    }
  });
});

async function waitFor(read, timeoutMs = 5000) {
  let started = Date.now();
  for (;;) {
    let value = read();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the stdio answer');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
