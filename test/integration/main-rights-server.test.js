/**
 * Integration test: MAIN changes one harmless setting on a running Portal through main_rights and undoes it, over
 * the MCP WebSocket and over HTTP. The Portal is an isolated instance with its own state directory and port. The caller
 * is resolved from real task secrets and stored runs, nothing about it is stubbed.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

import { TaskSecretStore, _resetTaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';

const SECRET_HEADER = 'x-agent-portal-task-secret';
const ENV = {
  PORTAL_LOCAL_GATEWAY_DIR: 'local-gateway',
  PORTAL_CONFIG_PATH: 'agent-portal.json',
  PORTAL_CHATS_DIR: 'agent-portal-chats',
  PORTAL_STATE_DIR: '',
  PORTAL_STATE_PATH: 'agent-portal-state.json',
  PORTAL_WAL_PATH: 'agent-portal.wal',
  AGENT_POOL_LEDGER_DIR: '',
};
const CHANGE = Object.freeze({
  action: 'preview',
  right: 'settings',
  key: 'reconcileMinutes',
  value: 20,
});

let stateDir;
let originalEnv;
let server;
let proxyManager;
let graph;
let port;
let secrets;
let store;

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-rights-server-'));
  originalEnv = Object.fromEntries(Object.keys(ENV).map(key => [key, process.env[key]]));
  for (let [key, name] of Object.entries(ENV)) process.env[key] = path.join(stateDir, name);
  _resetTaskSecretStore();
  store = new TaskSecretStore({ dir: stateDir });
  let secretOf = (taskId, slug) => store.mint({ taskId, serverAssignedSlug: slug }).secret;
  secrets = {
    main: secretOf('task-main', 'orchestrator'),
    workerOfMainCard: secretOf('task-main-worker', 'backend-engineer'),
    projectOrchestrator: secretOf('task-project', 'orchestrator'),
    worker: secretOf('task-worker', 'main'),
  };
  let projectRoot = path.join(stateDir, 'project');
  fs.mkdirSync(projectRoot, { recursive: true });
  let { startWebServer } = await import('../../src/node/server/web-server.js');
  let { getStateGraph } = await import('../../src/node/state-graph.js');
  let { getWorkflowBoardService } = await import('../../src/node/workflow-board-service.js');
  ({ server, proxyManager } = startWebServer(projectRoot));
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  port = server.address().port;
  graph = getStateGraph();
  let boardId = getWorkflowBoardService(proxyManager).ensureBoard().id;
  let set = (at, value) => ({ op: 'set', path: at, value });
  let run = (id, cardId, taskId, projectOrchestrator) => set(`workflowRuns/${id}`, { id, cardId, boardId, status: 'running', taskIds: [taskId], projectOrchestrator });
  graph.commit([
    set('workflowCards/card-main', { id: 'card-main', boardId, columnId: 'ready', title: 'Global task', version: 1, metadata: { mainRequest: true } }),
    set('workflowCards/card-site', { id: 'card-site', boardId, columnId: 'ready', title: 'Site task', version: 1, projectId: 'site', metadata: {} }),
    run('run-main', 'card-main', 'task-main', 'main'),
    run('run-main-worker', 'card-main', 'task-main-worker', null),
    run('run-project', 'card-site', 'task-project', 'site-key'),
    run('run-worker', 'card-site', 'task-worker', null),
    set('tasks/task-foreign', { projectId: 'other', status: 'running' }),
  ], 'test');
});

after(async () => {
  proxyManager?.stopAll();
  if (server?.listening) {
    let closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
  await graph?.flushChatWrites();
  graph?.flush();
  _resetTaskSecretStore();
  for (let [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function payloadOf(message) {
  let text = message.result.content[0].text;
  return text.startsWith('{') ? JSON.parse(text) : { ok: false, error: text };
}

function overSocket(secret, args, name = 'main_rights') {
  return new Promise((resolve, reject) => {
    let socket = new WebSocket(`ws://127.0.0.1:${port}/mcp-ws`, { headers: secret ? { [SECRET_HEADER]: secret } : {} });
    socket.on('error', reject);
    socket.on('open', () => socket.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })));
    socket.on('message', (raw) => {
      let message = JSON.parse(raw.toString());
      if (message.id !== 1) return;
      socket.close();
      resolve(payloadOf(message));
    });
  });
}

async function overHttp(secret, args, name = 'main_rights') {
  let headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(secret ? { [SECRET_HEADER]: secret } : {}),
  };
  let post = async (body, session = {}) => {
    let response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { ...headers, ...session }, body: JSON.stringify(body) });
    return { session: response.headers.get('mcp-session-id'), text: await response.text() };
  };
  let { session } = await post({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'MAIN', version: '1' } },
  });
  let { text } = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }, session ? { 'mcp-session-id': session } : {});
  return payloadOf(JSON.parse(text.startsWith('{') ? text : text.split('data: ').at(-1)));
}

function reconcileMinutes() {
  return graph.getSettings().workspaceLifecycle?.reconcileMinutes;
}

function rows() {
  return Object.values(graph.get('workflowTransitions') ?? {})
    .filter(event => event.eventType === 'caller.action')
    .map(event => event.sideEffects[0])
    .filter(row => row.action.startsWith('main_right.') || row.action === 'task.stop');
}

for (let [transport, call] of [['the MCP WebSocket', overSocket], ['HTTP', overHttp]]) {
  describe(`main_rights over ${transport}`, () => {
    it('lets MAIN change one setting and undo it, and shows both in the history and the journal', async (t) => {
      let start = rows().length;
      let preview = await call(secrets.main, CHANGE);
      assert.equal(preview.ok, true, preview.error);
      let applied = await call(secrets.main, { action: 'apply', previewId: preview.previewId });
      assert.equal(reconcileMinutes(), 20);
      let undone = await call(secrets.main, { action: 'undo', recordId: applied.recordId });
      assert.equal(undone.ok, true, undone.error);
      assert.equal(reconcileMinutes(), preview.before);
      let { history } = await call(secrets.main, { action: 'list' });
      let entries = history.filter(entry => [applied.recordId, undone.recordId].includes(entry.id));
      assert.deepEqual(entries.map(entry => entry.action).sort(), ['apply', 'undo']);
      let added = rows().slice(start);
      assert.deepEqual(added.map(row => [row.action, row.target, row.result, row.caller.runId]), ['preview', 'apply', 'undo']
        .map(action => [`main_right.${action}`, 'settings.reconcileMinutes', 'accepted', 'run-main']));
      for (let { action, target, before, after } of entries) t.diagnostic(`${action} ${target}: ${before} to ${after}`);
    });

    for (let who of ['workerOfMainCard', 'projectOrchestrator', 'worker', 'none']) {
      it(`refuses the caller "${who}" and records it`, async () => {
        let start = rows().length;
        assert.equal((await call(secrets[who], CHANGE)).ok, false);
        assert.deepEqual(rows().slice(start).map(row => [row.result, row.reason]), [['refused', 'not_main']]);
      });
    }

    it('refuses a run that stops a task of another project', async () => {
      let start = rows().length;
      for (let who of ['workerOfMainCard', 'projectOrchestrator']) {
        assert.match((await call(secrets[who], { taskId: 'task-foreign' }, 'cancel_chat_task')).error, /own project/);
      }
      assert.deepEqual(rows().slice(start).map(row => [row.action, row.target, row.result, row.reason]), Array(2)
        .fill(['task.stop', 'task:task-foreign', 'refused', 'other_project']));
    });
  });
}

describe('a MAIN run that is over', () => {
  it('is refused on the next call after its secret is revoked or its run ends', async () => {
    assert.equal((await overHttp(secrets.main, { action: 'list' })).ok, true);
    graph.commit([{ op: 'merge', path: 'workflowRuns/run-main', value: { status: 'completed' } }], 'test');
    assert.equal((await overHttp(secrets.main, { action: 'list' })).ok, false);
    graph.commit([{ op: 'merge', path: 'workflowRuns/run-main', value: { status: 'running' } }], 'test');
    assert.equal((await overHttp(secrets.main, { action: 'list' })).ok, true);
    store.revokeTask?.('task-main');
    store.revoke?.(secrets.main);
    assert.equal((await overHttp(secrets.main, { action: 'list' })).ok, false);
  });
});
