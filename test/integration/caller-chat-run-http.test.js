/**
 * Integration test: the chat run route (HTTP POST /api/chats/run) on a real portal server in isolation cycle mode,
 * where the route is served. Agent Pool is stubbed at the proxy seam. Covers a plan-limited agent run that restarts
 * a chat with a wider mode, an in-limit agent restart, and the owner page. Uses its own state directory and port.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { TaskSecretStore, _resetTaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';
import { resolveRequestCaller } from '../../src/node/server/agent-identity-resolver.js';

const TEST_ENV_KEYS = [
  'PORTAL_LOCAL_GATEWAY_DIR',
  'PORTAL_CONFIG_PATH',
  'PORTAL_CHATS_DIR',
  'PORTAL_STATE_DIR',
  'PORTAL_STATE_PATH',
  'PORTAL_WAL_PATH',
  'AGENT_POOL_LEDGER_DIR',
  'AGENT_PORTAL_MEMORY_ROOT',
  'PORTAL_UI_CYCLE',
];
const PROMPT_MARKER = 'PROMPT-MARKER-6642';
const NEW_TASK = '7c2e9b10-3f4a-4d5e-8a6b-1c2d3e4f5a6b';

let stateDir;
let originalEnv;
let server;
let proxyManager;
let stateGraphModule;
let port;
let agentSecret;
let calls;
let originalRequestFromChild;
let requestSeq = 0;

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

function graph() {
  return stateGraphModule.getStateGraph();
}

function journal() {
  return Object.values(graph().get('workflowTransitions') ?? {})
    .filter(event => event.eventType === 'caller.action')
    .map(event => event.sideEffects[0]);
}

function snapshotOf(statePath) {
  return JSON.stringify(graph().get(statePath) ?? null);
}

function chatRun(headers, action, params) {
  requestSeq += 1;
  return send({
    method: 'POST',
    path: '/api/chats/run',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ requestId: `${Date.now()}-chatrun-${requestSeq}`, action, params }),
  });
}

function makeChat({ approval_mode = null, pendingTaskId = null } = {}) {
  let { id } = graph().createChat({ name: 'limit chat', agent: 'implementer', approval_mode }, 'test');
  if (pendingTaskId) graph().updateChatTask(id, pendingTaskId);
  return id;
}

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caller-chat-run-http-'));
  originalEnv = Object.fromEntries(TEST_ENV_KEYS.map(key => [key, process.env[key]]));
  process.env.PORTAL_LOCAL_GATEWAY_DIR = path.join(stateDir, 'local-gateway');
  process.env.PORTAL_CONFIG_PATH = path.join(stateDir, 'agent-portal.json');
  process.env.PORTAL_CHATS_DIR = path.join(stateDir, 'agent-portal-chats');
  process.env.PORTAL_STATE_DIR = stateDir;
  process.env.PORTAL_STATE_PATH = path.join(stateDir, 'agent-portal-state.json');
  process.env.PORTAL_WAL_PATH = path.join(stateDir, 'agent-portal.wal');
  process.env.AGENT_POOL_LEDGER_DIR = stateDir;
  process.env.PORTAL_UI_CYCLE = '1';
  _resetTaskSecretStore();
  agentSecret = new TaskSecretStore({ dir: stateDir }).mint({ taskId: 'task-agent', serverAssignedSlug: 'implementer' }).secret;
  let projectRoot = path.join(stateDir, 'project');
  fs.mkdirSync(projectRoot, { recursive: true });
  let { startWebServer } = await import('../../src/node/server/web-server.js');
  stateGraphModule = await import('../../src/node/state-graph.js');
  ({ server, proxyManager } = startWebServer(projectRoot));
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  port = server.address().port;
  calls = [];
  originalRequestFromChild = proxyManager.requestFromChild;
  proxyManager.requestFromChild = async (serverName, method, params) => {
    calls.push(params?.name);
    if (params?.name === 'delegate_task') {
      return { isError: false, content: [{ type: 'text', text: `Started ${NEW_TASK}` }], structuredContent: { taskId: NEW_TASK } };
    }
    return { isError: false, content: [{ type: 'text', text: 'ok' }] };
  };
  graph().commit([{ op: 'merge', path: 'tasks/task-agent', value: { approvalMode: 'plan', resourceGroup: null } }], 'test');
});

beforeEach(() => {
  calls.length = 0;
});

after(async () => {
  if (proxyManager && originalRequestFromChild) proxyManager.requestFromChild = originalRequestFromChild;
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

function agentRequestHeaders() {
  return {
    'x-agent-portal-task-secret': agentSecret,
    origin: `http://127.0.0.1:${port}`,
    'sec-fetch-site': 'same-origin',
  };
}

describe('the chat run route refuses a plan-limited agent restart with a wider mode', () => {
  it('answers 403 at the receipt gate with no cancel and one refused chat.run row, no prompt or secret in it', async () => {
    let chatId = makeChat({ approval_mode: 'plan', pendingTaskId: 'task-agent' });
    let before = snapshotOf(`chats/${chatId}`);
    let rows = journal().length;
    let response = await chatRun(agentRequestHeaders(), 'restart', {
      chatId,
      taskId: 'task-agent',
      prompt: PROMPT_MARKER,
      approval_mode: 'yolo',
    });
    assert.equal(response.status, 403, response.text);
    assert.deepEqual(calls, []);
    assert.equal(snapshotOf(`chats/${chatId}`), before);
    let added = journal().slice(rows);
    assert.deepEqual(added.map(item => [item.action, item.target, item.result, item.caller.type]), [['chat.run', 'chat.run', 'refused', 'agent_run']]);
    assert.equal(JSON.stringify(added).includes(PROMPT_MARKER), false);
    assert.equal(JSON.stringify(added).includes(agentSecret), false);
  });
});

describe('the run command the route calls applies the same restart guard before any cancel', () => {
  let chatWs;

  before(() => {
    chatWs = proxyManager.chatWsServer;
  });

  it('refuses a plan-limited agent restart with yolo: no cancel, no start, record unchanged, one row', async () => {
    let chatId = makeChat({ approval_mode: 'plan', pendingTaskId: 'task-agent' });
    let before = snapshotOf(`chats/${chatId}`);
    let rows = journal().length;
    let caller = resolveRequestCaller({ headers: { 'x-agent-portal-task-secret': agentSecret } });
    let result = await chatWs.runCommand('restart', { chatId, taskId: 'task-agent', prompt: PROMPT_MARKER, approval_mode: 'yolo' }, { caller });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.refusal.field, 'approval_mode');
    assert.deepEqual(calls, []);
    assert.equal(snapshotOf(`chats/${chatId}`), before);
    let added = journal().slice(rows).filter(item => item.action === 'settings.limits');
    assert.deepEqual(added.map(item => [item.target, item.result, item.reason]), [[`chat:${chatId}`, 'refused', 'approval_mode']]);
    assert.equal(JSON.stringify(added).includes(PROMPT_MARKER), false);
  });

  it('lets an in-limit agent restart cancel and then start, in that order', async () => {
    let chatId = makeChat({ approval_mode: 'plan', pendingTaskId: 'task-agent' });
    let caller = resolveRequestCaller({ headers: { 'x-agent-portal-task-secret': agentSecret } });
    let result = await chatWs.runCommand('restart', { chatId, taskId: 'task-agent', prompt: 'in-limit', approval_mode: 'plan' }, { caller });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(calls, ['cancel_task', 'delegate_task']);
  });

  it('lets the owner page restart with yolo, cancel first and then start', async () => {
    let chatId = makeChat({ approval_mode: 'yolo', pendingTaskId: 'task-owner' });
    let result = await chatWs.runCommand('restart', { chatId, taskId: 'task-owner', prompt: 'owner', approval_mode: 'yolo' }, { caller: { type: 'owner_page', name: 'owner', taskId: null, runId: null } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(calls, ['cancel_task', 'delegate_task']);
  });
});
