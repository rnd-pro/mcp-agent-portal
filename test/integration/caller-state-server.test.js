/**
 * Integration test: the caller rules on a real portal server. Sends the same state writes over HTTP and the state
 * WebSocket, the reset, stop, restart, desktop start, settings and a set of settings.write routes, with an agent
 * run's task secret, an expired secret, an unknown secret, the owner's page and an unidentified program. Checks the
 * state, the response and the caller journal rows. Uses its own state directory and ephemeral port.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

import { TaskSecretStore, _resetTaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';
import { localToolToken } from '../../src/node/server/local-tool-token.js';
import { setVerifiedRunLookup } from '../../src/node/server/agent-identity-resolver.js';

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
const BODY_MARKER = 'BODY-MARKER-7319';
const PARITY_PATHS = [
  ['settings/agentPortal/activeResourceGroup', 'maximum'],
  ['settings', { agentPortal: { activeResourceGroup: 'maximum' } }],
  ['workflowLeases/parity-card', { owner: 'agent' }],
  ['workflowTransitions/parity-journal', { eventType: 'forged' }],
  ['orchestrationMain/parity', { main: true }],
  ['workflowCards/parity-card/approvalMode', 'yolo'],
  ['mainRights', { forged: { action: 'apply', right: 'settings' } }],
  ['mainRights/forged', { action: 'apply', right: 'settings' }],
];

let stateDir;
let originalEnv;
let server;
let proxyManager;
let stateGraphModule;
let port;
let agentSecret;
let expiredSecret;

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

function ownerHeaders() {
  return {
    origin: `http://127.0.0.1:${port}`,
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
  };
}

function agentHeaders(secret) {
  return { 'x-agent-portal-task-secret': secret, 'content-type': 'application/json' };
}

function graph() {
  return stateGraphModule.getStateGraph();
}

function journal() {
  return Object.values(graph().get('workflowTransitions') ?? {})
    .filter(event => event.eventType === 'caller.action')
    .map(event => event.sideEffects[0]);
}

function snapshotOf(pathValue) {
  return JSON.stringify(graph().get(pathValue) ?? null);
}

function wsCommit(headers, ops, extra = {}) {
  return new Promise((resolve, reject) => {
    let socket = new WebSocket(`ws://127.0.0.1:${port}/ws/state`, { headers });
    let messages = [];
    let timer;
    socket.on('message', (raw) => {
      let msg = JSON.parse(raw.toString());
      if (msg.id !== undefined) messages.push(msg);
    });
    socket.on('error', reject);
    socket.on('open', () => {
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'commit', params: { ops, source: 'owner', ...extra } }));
      timer = setTimeout(() => {
        socket.close();
        resolve(messages);
      }, 400);
    });
    socket.on('close', () => clearTimeout(timer));
  });
}

before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caller-state-server-'));
  originalEnv = Object.fromEntries(TEST_ENV_KEYS.map(key => [key, process.env[key]]));
  process.env.PORTAL_LOCAL_GATEWAY_DIR = path.join(stateDir, 'local-gateway');
  process.env.PORTAL_CONFIG_PATH = path.join(stateDir, 'agent-portal.json');
  process.env.PORTAL_CHATS_DIR = path.join(stateDir, 'agent-portal-chats');
  process.env.PORTAL_STATE_DIR = stateDir;
  process.env.PORTAL_STATE_PATH = path.join(stateDir, 'agent-portal-state.json');
  process.env.PORTAL_WAL_PATH = path.join(stateDir, 'agent-portal.wal');
  process.env.AGENT_POOL_LEDGER_DIR = stateDir;
  _resetTaskSecretStore();
  agentSecret = new TaskSecretStore({ dir: stateDir }).mint({ taskId: 'task-agent', serverAssignedSlug: 'implementer' }).secret;
  expiredSecret = new TaskSecretStore({ dir: stateDir, now: () => 0 }).mint({ taskId: 'task-old', serverAssignedSlug: 'implementer' }).secret;
  let projectRoot = path.join(stateDir, 'project');
  fs.mkdirSync(projectRoot, { recursive: true });
  let { startWebServer } = await import('../../src/node/server/web-server.js');
  stateGraphModule = await import('../../src/node/state-graph.js');
  ({ server, proxyManager } = startWebServer(projectRoot));
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  port = server.address().port;
});

after(async () => {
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

describe('the same state write gets the same decision on HTTP and the state WebSocket', () => {
  for (let [statePath, value] of PARITY_PATHS) {
    it(`refuses an identified agent run on ${statePath} and leaves the state unchanged`, async () => {
      let before = snapshotOf(statePath);
      let body = JSON.stringify({ ops: [{ op: 'set', path: statePath, value }], source: 'http', marker: BODY_MARKER });
      let rows = journal().length;
      let http = await send({ method: 'POST', path: '/api/state/commit', headers: agentHeaders(agentSecret), body });
      assert.equal(http.status, 403, http.text);
      let messages = await wsCommit(agentHeaders(agentSecret), [{ op: 'set', path: statePath, value }]);
      assert.equal(messages.length, 1, `${statePath} websocket answer`);
      assert.equal(messages[0].error.code, -32003);
      assert.equal(snapshotOf(statePath), before);
      let added = journal().slice(rows);
      assert.deepEqual(added.map(item => [item.action, item.target, item.result]), [
        ['settings.limits', 'state.commit', 'refused'],
        ['settings.limits', 'state.ws', 'refused'],
      ], statePath);
    });
  }

  it('keeps forged caller and source fields in a message from changing the decision', async () => {
    let rows = journal().length;
    let messages = await wsCommit(
      agentHeaders(agentSecret),
      [{ op: 'set', path: 'workflowCards/forged/approvalMode', value: 'yolo' }],
      { caller: { type: 'owner_page', name: 'owner' }, source: 'owner' },
    );
    assert.equal(messages[0].error.code, -32003);
    assert.equal(journal().slice(rows).length, 1);
    assert.equal(journal().at(-1).caller.type, 'agent_run');
  });
});

describe('the owner page, an unidentified program and unknown or expired secrets', () => {
  it('applies the owner page limit write and records it accepted', async () => {
    let rows = journal().length;
    await wsCommit(ownerWsHeaders(), [{ op: 'set', path: 'settings/agentPortal/activeResourceGroup', value: 'owner-group' }]);
    assert.equal(graph().get('settings/agentPortal/activeResourceGroup'), 'owner-group');
    assert.deepEqual(journal().slice(rows).map(item => [item.caller.type, item.target, item.result]), [
      ['owner_page', 'state.ws', 'accepted'],
    ]);
  });

  it('applies an unidentified program limit write and records it as unidentified', async () => {
    let rows = journal().length;
    await wsCommit({}, [{ op: 'set', path: 'settings/agentPortal/activeResourceGroup', value: 'program-group' }]);
    assert.equal(graph().get('settings/agentPortal/activeResourceGroup'), 'program-group');
    assert.deepEqual(journal().slice(rows).map(item => [item.caller.type, item.result]), [['unidentified', 'accepted']]);
  });

  it('records an unknown secret and an expired secret as unidentified', async () => {
    for (let secret of ['not-a-minted-secret', expiredSecret]) {
      let rows = journal().length;
      await wsCommit(agentHeaders(secret), [{ op: 'set', path: 'settings/agentPortal/activeResourceGroup', value: 'stale-group' }]);
      assert.equal(graph().get('settings/agentPortal/activeResourceGroup'), 'stale-group');
      assert.deepEqual(journal().slice(rows).map(item => item.caller.type), ['unidentified']);
    }
  });

  it('adds no row for an ordinary write by the owner page', async () => {
    let rows = journal().length;
    let messages = await wsCommit(ownerWsHeaders(), [{ op: 'set', path: 'ui/layouts/ordinary', value: { panel: 'open' } }]);
    assert.equal(messages.length, 0);
    assert.deepEqual(graph().get('ui/layouts/ordinary'), { panel: 'open' });
    let http = await send({
      method: 'POST',
      path: '/api/state/commit',
      headers: ownerHeaders(),
      body: JSON.stringify({ ops: [{ op: 'set', path: 'ui/layouts/ordinary', value: { panel: 'closed' } }] }),
    });
    assert.equal(http.status, 200, http.text);
    assert.equal(journal().length, rows);
  });
});

function ownerWsHeaders() {
  return { origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' };
}

describe('stop, restart, desktop start and settings', () => {
  it('refuses an agent run stop and restart, leaves the process running and records each refusal', async () => {
    let rows = journal().length;
    let stop = await send({ method: 'POST', path: '/api/stop', headers: agentHeaders(agentSecret), body: '{}' });
    assert.equal(stop.status, 403, stop.text);
    let restart = await send({ method: 'POST', path: '/api/restart', headers: agentHeaders(agentSecret), body: '{}' });
    assert.equal(restart.status, 403, restart.text);
    assert.deepEqual(journal().slice(rows).map(item => [item.action, item.target, item.result]), [
      ['process.stop', 'portal', 'refused'],
      ['process.restart', 'portal', 'refused'],
    ]);
  });

  it('answers an unidentified desktop start with one refused row and no accepted row', async () => {
    let rows = journal().length;
    let started = await send({ method: 'POST', path: '/api/runtime/continuity/desktop/start', body: '{}' });
    assert.equal(started.status, 403, started.text);
    let added = journal().slice(rows).filter(item => item.target === 'desktop.start');
    assert.deepEqual(added.map(item => item.result), ['refused']);
  });

  it('refuses an agent run settings limit write and records it', async () => {
    let rows = journal().length;
    let before = snapshotOf('settings/agentPortal/activeResourceGroup');
    let body = JSON.stringify({ agentPortal: { activeResourceGroup: 'agent-group' }, marker: BODY_MARKER });
    let settings = await send({ method: 'POST', path: '/api/settings', headers: agentHeaders(agentSecret), body });
    assert.equal(settings.status, 403, settings.text);
    assert.equal(snapshotOf('settings/agentPortal/activeResourceGroup'), before);
    assert.deepEqual(journal().slice(rows).map(item => [item.action, item.result]), [['settings.limits', 'refused']]);
  });

  it('journals an owner settings write that fails validation as failed', async () => {
    let rows = journal().length;
    let body = JSON.stringify({ projectsRoot: 'relative/path' });
    let settings = await send({ method: 'POST', path: '/api/settings', headers: ownerHeaders(), body });
    assert.equal(settings.status, 400, settings.text);
    assert.deepEqual(journal().slice(rows).map(item => [item.action, item.target, item.result]), [
      ['settings.write', 'settings', 'failed'],
    ]);
  });
});

describe('settings.write routes are recorded once with their final result', () => {
  for (let [method, route] of [
    ['POST', '/api/cli/config'],
    ['PUT', '/api/google-workspace/permissions'],
    ['POST', '/api/model-pool/credentials'],
    ['POST', '/api/tracker-queue/pause'],
    ['POST', '/api/tracker-queue/resume'],
    ['POST', '/api/projects/update'],
    ['POST', '/api/workspaces/settings'],
    ['DELETE', '/api/google-workspace/client'],
  ]) {
    it(`records ${method} ${route} as one row with its status`, async () => {
      let rows = journal().length;
      let response = await send({ method, path: route, headers: ownerHeaders(), body: JSON.stringify({ marker: BODY_MARKER }) });
      let added = journal().slice(rows).filter(item => item.target === `${method} ${route}`);
      assert.equal(added.length, 1, `${method} ${route} answered ${response.status}`);
      assert.equal(added[0].action, 'settings.write');
      assert.equal(added[0].result, response.status < 400 ? 'accepted' : 'failed');
      assert.notEqual(response.status, 403);
    });
  }
});

describe('reset is refused for identified agent runs and survives an owner reset', () => {
  it('refuses an agent reset with state and journal intact, for both keepSettings values', async () => {
    let before = snapshotOf('settings/agentPortal/activeResourceGroup');
    let rows = journal().length;
    for (let keepSettings of [true, false]) {
      let response = await send({
        method: 'POST',
        path: '/api/state/reset',
        headers: agentHeaders(agentSecret),
        body: JSON.stringify({ keepSettings, marker: BODY_MARKER }),
      });
      assert.equal(response.status, 403, response.text);
    }
    assert.equal(snapshotOf('settings/agentPortal/activeResourceGroup'), before);
    let added = journal().slice(rows);
    assert.deepEqual(added.map(item => [item.action, item.target, item.result]), [
      ['state.reset', 'state.reset', 'refused'],
      ['state.reset', 'state.reset+settings', 'refused'],
    ]);
  });

  it('keeps every journal row free of the secrets and of the request bodies', () => {
    let serialized = JSON.stringify(journal());
    assert.ok(!serialized.includes(agentSecret));
    assert.ok(!serialized.includes(expiredSecret));
    assert.ok(!serialized.includes(BODY_MARKER));
  });

  it('leaves exactly one accepted row after an owner reset', async () => {
    let response = await send({
      method: 'POST',
      path: '/api/state/reset',
      headers: ownerHeaders(),
      body: JSON.stringify({ keepSettings: true }),
    });
    assert.equal(response.status, 200, response.text);
    let rows = journal();
    assert.deepEqual(rows.map(item => [item.caller.type, item.action, item.target, item.result]), [
      ['owner_page', 'state.reset', 'state.reset', 'accepted'],
    ]);
  });

});

describe('resource groups written through the MCP call route', () => {
  it('refuses an agent run create_group before the child server is called, with one refused row and no request content', async () => {
    let rows = journal().length;
    let body = JSON.stringify({
      serverName: 'agent-pool',
      method: 'tools/call',
      params: {
        name: 'create_group',
        arguments: { name: BODY_MARKER, provider: 'claude', model: 'claude-opus-5-6', approval_mode: 'yolo', max_agents: 50 },
      },
    });
    let answer = await send({ method: 'POST', path: '/api/mcp-call', headers: agentHeaders(agentSecret), body });
    assert.equal(answer.status, 403, answer.text);
    assert.deepEqual(journal().slice(rows).map(item => [item.action, item.target, item.result]), [
      ['settings.limits', 'settings.groups', 'refused'],
    ]);
    assert.equal(JSON.stringify(journal().slice(rows)).includes(BODY_MARKER), false);
  });

  it('refuses an array-valued tool name that would otherwise pass the allow-list', async () => {
    let body = JSON.stringify({
      serverName: 'agent-pool',
      method: 'tools/call',
      params: { name: ['create_group'], arguments: { name: 'x' } },
    });
    let answer = await send({ method: 'POST', path: '/api/mcp-call', headers: agentHeaders(agentSecret), body });
    assert.equal(answer.status, 403, answer.text);
  });
});

describe('group tools reached through the MCP HTTP endpoint', () => {
  let childCalls = [];
  let originalRequest;
  let mainSecret;
  let session;

  function postMcp(payload, headers = {}) {
    return new Promise((resolve, reject) => {
      let body = JSON.stringify(payload);
      let req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/mcp',
        headers: {
          host: `127.0.0.1:${port}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': String(Buffer.byteLength(body)),
          ...headers,
        },
      }, (res) => {
        let text = '';
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      });
      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }

  function toolCall(name, args, secret) {
    return postMcp({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name, arguments: args },
    }, { 'mcp-session-id': session, ...(secret ? { 'x-agent-portal-task-secret': secret } : {}) });
  }

  function groupRows(from) {
    return journal().slice(from).filter(item => item.action === 'settings.limits');
  }

  before(async () => {
    mainSecret = new TaskSecretStore({ dir: stateDir }).mint({ taskId: 'task-main', serverAssignedSlug: 'orchestrator' }).secret;
    originalRequest = proxyManager.requestFromChild;
    proxyManager.servers.set('agent-pool', { command: 'stub', args: [], agents: 0, crashes: 0 });
    proxyManager.servers.set('project-graph', { command: 'stub', args: [], agents: 0, crashes: 0 });
    proxyManager.requestFromChild = async (serverName, method, params) => {
      if (method === 'tools/list') {
        let tools = serverName === 'agent-pool'
          ? [{ name: 'create_group', inputSchema: { type: 'object' } }, { name: 'delete_group', inputSchema: { type: 'object' } }]
          : [{ name: 'get_skeleton', inputSchema: { type: 'object' } }];
        return { tools };
      }
      childCalls.push({ serverName, method, name: params?.name });
      return { content: [{ type: 'text', text: 'child answer' }] };
    };
    let init = await postMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } } }, { 'x-agent-portal-task-secret': agentSecret });
    session = init.headers['mcp-session-id'];
    assert.ok(session, init.text);
  });

  after(() => {
    proxyManager.requestFromChild = originalRequest;
    proxyManager.servers.delete('agent-pool');
    proxyManager.servers.delete('project-graph');
  });

  it('refuses an agent run create_group and delete_group: child not called, one refused row each, no request content', async () => {
    childCalls = [];
    let rows = journal().length;
    for (let name of ['create_group', 'delete_group']) {
      let answer = await toolCall(name, { name: BODY_MARKER }, agentSecret);
      assert.match(answer.text, /internal to Agent Portal/, answer.text);
    }
    assert.deepEqual(childCalls, []);
    assert.deepEqual(groupRows(rows).map(item => [item.target, item.result, item.caller.type]), [
      ['settings.groups', 'refused', 'agent_run'],
      ['settings.groups', 'refused', 'agent_run'],
    ]);
    assert.equal(JSON.stringify(journal().slice(rows)).includes(BODY_MARKER), false);
  });

  it('refuses the same group write through the call_tool meta tool with one refused row', async () => {
    childCalls = [];
    let rows = journal().length;
    let answer = await toolCall('call_tool', { name: 'create_group', arguments: { name: 'x' } }, agentSecret);
    assert.match(answer.text, /internal to Agent Portal|Refused/, answer.text);
    assert.deepEqual(childCalls, []);
    assert.deepEqual(groupRows(rows).map(item => item.result), ['refused']);
  });

  it('refuses a MAIN run create_group with one refused row', async () => {
    childCalls = [];
    let rows = journal().length;
    await toolCall('create_group', { name: 'main-group' }, mainSecret);
    assert.deepEqual(childCalls, []);
    assert.deepEqual(groupRows(rows).map(item => [item.result, item.caller.type]), [['refused', 'agent_run']]);
  });

  it('refuses an unidentified local program the same way and records it as unidentified', async () => {
    childCalls = [];
    let rows = journal().length;
    let init = await postMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'local', version: '0' } } });
    await postMcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'create_group', arguments: { name: 'local-group' } } }, { 'mcp-session-id': init.headers['mcp-session-id'] });
    assert.deepEqual(childCalls, []);
    assert.deepEqual(groupRows(rows).map(item => [item.result, item.caller.type]), [['refused', 'unidentified']]);
  });

  it('keeps an unguarded child tool working for an agent run, with no row', async () => {
    childCalls = [];
    let rows = journal().length;
    let answer = await toolCall('get_skeleton', { path: '.' }, agentSecret);
    assert.equal(answer.status, 200, answer.text);
    assert.match(answer.text, /child answer/);
    assert.deepEqual(childCalls.map(call => call.name), ['get_skeleton']);
    assert.equal(groupRows(rows).length, 0);
  });

  it('refuses an agent run update_chat nested in call_tool and leaves the chat unchanged', async () => {
    let { id: chatId } = graph().createChat({ name: 'nested-chat', approval_mode: 'plan' }, 'test');
    setVerifiedRunLookup(taskId => (taskId === 'task-agent'
      ? { runId: 'run-nested', cardId: 'card-nested', main: false, limits: { approvalMode: 'plan', resourceGroup: 'economy' } }
      : null));
    try {
      let rows = journal().length;
      let answer = await toolCall('call_tool', { name: 'update_chat', arguments: { chatId, approval_mode: 'yolo' } }, agentSecret);
      assert.match(answer.text, /may not set chat approval_mode/, answer.text);
      assert.equal(graph().getChat(chatId).approval_mode, 'plan');
      assert.deepEqual(groupRows(rows).map(item => [item.target, item.result, item.reason]), [
        [`chat:${chatId}`, 'refused', 'approval_mode'],
      ]);
    } finally {
      setVerifiedRunLookup(() => null);
    }
  });
});

describe('agent definitions written through the file route', () => {
  let memoryRoot;
  let reviewerPath;
  let original = '---\nname: reviewer\nresource_group: balanced\n---\nRole text.\n';

  before(() => {
    memoryRoot = path.join(stateDir, 'team-memory');
    fs.mkdirSync(path.join(memoryRoot, 'agents'), { recursive: true });
    reviewerPath = path.join(memoryRoot, 'agents', 'reviewer.md');
    fs.writeFileSync(reviewerPath, original);
    process.env.AGENT_PORTAL_MEMORY_ROOT = memoryRoot;
  });

  function writeFile(headers, relPath, content) {
    return send({ method: 'POST', path: '/api/agent-portal/file', headers, body: JSON.stringify({ path: relPath, content }) });
  }

  it('refuses an agent run that changes a resource group: file unchanged, one refused row', async () => {
    let rows = journal().length;
    let answer = await writeFile(agentHeaders(agentSecret), 'agents/reviewer.md', original.replace('balanced', 'maximum'));
    assert.equal(answer.status, 403, answer.text);
    assert.equal(fs.readFileSync(reviewerPath, 'utf8'), original);
    assert.deepEqual(journal().slice(rows).map(item => [item.action, item.target, item.result]), [
      ['settings.limits', 'agent-definition', 'refused'],
    ]);
  });

  it('refuses an agent run that sets the limit through the alias key, and rejects a different-case path before any write', async () => {
    let alias = await writeFile(agentHeaders(agentSecret), 'agents/reviewer.md', '---\nname: reviewer\ngroup: maximum\n---\nRole text.\n');
    assert.equal(alias.status, 403, alias.text);
    let upper = await writeFile(agentHeaders(agentSecret), 'Agents/reviewer.md', original.replace('balanced', 'maximum'));
    assert.equal(upper.status, 400, upper.text);
    assert.match(upper.text, /not editable public team-memory content/);
    assert.equal(fs.readFileSync(reviewerPath, 'utf8'), original);
  });

  it('refuses an agent run that creates a new agent definition with a limit, and writes no file', async () => {
    let answer = await writeFile(agentHeaders(agentSecret), 'agents/newcomer.md', '---\nname: newcomer\nprovider: claude\n---\nText.\n');
    assert.equal(answer.status, 403, answer.text);
    assert.equal(fs.existsSync(path.join(memoryRoot, 'agents', 'newcomer.md')), false);
  });

  it('allows an agent run to edit role text only, recorded once as a plain write', async () => {
    let rows = journal().length;
    let edited = original.replace('Role text.', 'Sharper role text.');
    let answer = await writeFile(agentHeaders(agentSecret), 'agents/reviewer.md', edited);
    assert.equal(answer.status, 200, answer.text);
    assert.equal(fs.readFileSync(reviewerPath, 'utf8'), edited);
    assert.deepEqual(journal().slice(rows).map(item => [item.action, item.target, item.result]), [
      ['settings.write', 'agent-portal.file', 'accepted'],
    ]);
    fs.writeFileSync(reviewerPath, original);
  });

  it('lets the owner page change the limit, recorded once as accepted', async () => {
    let rows = journal().length;
    let answer = await writeFile(ownerHeaders(), 'agents/reviewer.md', original.replace('balanced', 'maximum'));
    assert.equal(answer.status, 200, answer.text);
    assert.match(fs.readFileSync(reviewerPath, 'utf8'), /resource_group: maximum/);
    assert.deepEqual(journal().slice(rows).map(item => [item.action, item.target, item.result, item.caller.type]), [
      ['settings.limits', 'agent-definition', 'accepted', 'owner_page'],
    ]);
    fs.writeFileSync(reviewerPath, original);
  });

  after(() => {
    delete process.env.AGENT_PORTAL_MEMORY_ROOT;
  });
});

describe('a named local tool calling a group write through the MCP call route', () => {
  it('reaches the child once and records one accepted row typed as a named local tool', async () => {
    let { localToolToken, TOOL_TOKEN_HEADER } = await import('../../src/node/server/local-tool-token.js');
    let token = localToolToken(stateDir);
    assert.ok(token, 'the local tool token is available in the isolated state dir');
    let calls = [];
    let originalRequest = proxyManager.requestFromChild;
    proxyManager.requestFromChild = async (serverName, method, params) => {
      calls.push({ serverName, method, name: params?.name });
      return { content: [{ type: 'text', text: 'created' }] };
    };
    try {
      let rows = journal().length;
      let body = JSON.stringify({ serverName: 'agent-pool', method: 'tools/call', params: { name: 'create_group', arguments: { name: 'cli-group' } } });
      let answer = await send({ method: 'POST', path: '/api/mcp-call', headers: { [TOOL_TOKEN_HEADER]: token, 'content-type': 'application/json' }, body });
      assert.equal(answer.status, 200, answer.text);
      assert.deepEqual(calls, [{ serverName: 'agent-pool', method: 'tools/call', name: 'create_group' }]);
      assert.deepEqual(journal().slice(rows).map(item => [item.action, item.target, item.result, item.caller.type]), [
        ['settings.limits', 'settings.groups', 'accepted', 'local_tool'],
      ]);
    } finally {
      proxyManager.requestFromChild = originalRequest;
    }
  });
});

const CLI_PATH = fileURLToPath(new URL('../../bin/mcp-agent-portal.js', import.meta.url));

function configFileOf() {
  return path.join(stateDir, 'agent-portal.json');
}

function readConfigText() {
  return fs.existsSync(configFileOf()) ? fs.readFileSync(configFileOf(), 'utf8') : null;
}

function gatewayRows(from) {
  return journal().slice(from).filter(item => item.target === 'settings.anthropicGateway')
    .map(item => [item.action, item.result, item.caller.type]);
}

function runGateway(args, extraEnv = {}) {
  let env = {};
  for (let [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('PORTAL_') && key !== 'AGENT_PORTAL_TASK_SECRET') env[key] = value;
  }
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf8',
      env: { ...env, HOME: path.join(stateDir, 'home'), PORTAL_CONFIG_PATH: configFileOf(), ...extraEnv },
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

describe('the anthropic gateway through the CLI and the state server', () => {
  it('refuses an agent run for enable and disable, and leaves the config unchanged', async () => {
    let before = readConfigText();
    let mcpUrl = `http://127.0.0.1:${port}/mcp`;
    let from = journal().length;
    let enable = await runGateway(['gateway', 'enable'], { PORTAL_MCP_URL: mcpUrl, AGENT_PORTAL_TASK_SECRET: agentSecret });
    let disable = await runGateway(['gateway', 'disable'], { PORTAL_MCP_URL: mcpUrl, AGENT_PORTAL_TASK_SECRET: agentSecret });
    assert.equal(enable.code, 1);
    assert.equal(disable.code, 1);
    assert.equal(readConfigText(), before);
    assert.deepEqual(gatewayRows(from), [
      ['settings.limits', 'refused', 'agent_run'],
      ['settings.limits', 'refused', 'agent_run'],
    ]);
    assert.equal(`${enable.stdout}${enable.stderr}${disable.stdout}${disable.stderr}`.includes(agentSecret), false);
  });

  it('lets a named local tool enable the gateway and records the local tool as caller', async () => {
    let token = localToolToken(stateDir);
    let from = journal().length;
    let out = await runGateway(['gateway', 'enable'], {
      PORTAL_MCP_URL: `http://127.0.0.1:${port}/mcp`,
      PORTAL_STATE_DIR: stateDir,
    });
    assert.equal(out.code, 0, out.stderr);
    let gateway = JSON.parse(fs.readFileSync(configFileOf(), 'utf8')).anthropicGateway;
    assert.equal(gateway.enabled, true);
    assert.deepEqual(gatewayRows(from), [['settings.limits', 'accepted', 'local_tool']]);
    let leaked = `${JSON.stringify(journal().slice(from))}${out.stdout}${out.stderr}`;
    assert.equal(leaked.includes(token), false);
    assert.equal(leaked.includes(gateway.authToken), false);
  });

  it('refuses enable and disable without a backend when a task secret is present', async () => {
    let before = readConfigText();
    let enable = await runGateway(['gateway', 'enable'], { AGENT_PORTAL_TASK_SECRET: agentSecret });
    let disable = await runGateway(['gateway', 'disable'], { AGENT_PORTAL_TASK_SECRET: agentSecret });
    assert.equal(enable.code, 1);
    assert.equal(disable.code, 1);
    assert.equal(readConfigText(), before);
  });
});

describe('a refused backend start is journaled by the owning Portal', () => {
  let startMainSecret;

  before(() => {
    startMainSecret = new TaskSecretStore({ dir: stateDir }).mint({ taskId: 'task-start-main', serverAssignedSlug: 'orchestrator' }).secret;
  });

  it('answers a verified agent start report with 403 and exactly one refused process.replace row', async () => {
    let rows = journal().length;
    let answer = await send({ method: 'POST', path: '/api/runtime/start-refused', headers: agentHeaders(agentSecret), body: '{}' });
    assert.equal(answer.status, 403, answer.text);
    let added = journal().slice(rows);
    assert.deepEqual(added.map(item => [item.action, item.target, item.result, item.caller.type]), [
      ['process.replace', 'portal.start', 'refused', 'agent_run'],
    ]);
    assert.equal(JSON.stringify(added).includes(agentSecret), false);
  });

  it('refuses a verified MAIN start report the same way', async () => {
    let rows = journal().length;
    let answer = await send({ method: 'POST', path: '/api/runtime/start-refused', headers: agentHeaders(startMainSecret), body: '{}' });
    assert.equal(answer.status, 403, answer.text);
    assert.deepEqual(journal().slice(rows).map(item => [item.action, item.target, item.result, item.caller.type]), [
      ['process.replace', 'portal.start', 'refused', 'agent_run'],
    ]);
  });

  it('records an unknown secret as unidentified and leaves the local refusal to the agent', async () => {
    let rows = journal().length;
    let answer = await send({ method: 'POST', path: '/api/runtime/start-refused', headers: agentHeaders('unknown-start-secret'), body: '{}' });
    assert.equal(answer.status, 409, answer.text);
    assert.deepEqual(journal().slice(rows).map(item => [item.action, item.target, item.result, item.caller.type]), [
      ['process.replace', 'portal.start', 'failed', 'unidentified'],
    ]);
  });
});

describe('agent definitions installed from the open library', () => {
  let memoryRoot;
  let libraryRoot;
  let reviewerPath;
  let original = '---\nname: reviewer\nresource_group: balanced\n---\nRole text.\n';

  before(() => {
    memoryRoot = path.join(stateDir, 'install-team-memory');
    libraryRoot = path.join(stateDir, 'install-open-library');
    fs.mkdirSync(path.join(memoryRoot, 'agents'), { recursive: true });
    fs.mkdirSync(path.join(libraryRoot, 'agents'), { recursive: true });
    reviewerPath = path.join(memoryRoot, 'agents', 'reviewer.md');
    fs.writeFileSync(reviewerPath, original);
    process.env.AGENT_PORTAL_MEMORY_ROOT = memoryRoot;
    process.env.AGENT_PORTAL_OPEN_LIBRARY_DIR = libraryRoot;
  });

  after(() => {
    delete process.env.AGENT_PORTAL_MEMORY_ROOT;
    delete process.env.AGENT_PORTAL_OPEN_LIBRARY_DIR;
  });

  function install(headers, content) {
    fs.writeFileSync(path.join(libraryRoot, 'agents', 'library-reviewer.md'), content);
    return send({
      method: 'POST',
      path: '/api/agent-portal/open-library/install',
      headers,
      body: JSON.stringify({ sourcePath: 'agents/library-reviewer.md', targetPath: 'agents/reviewer.md' }),
    });
  }

  it('refuses an agent run that installs a changed model or resource group: file unchanged, one refused row', async () => {
    let rows = journal().length;
    let answer = await install(agentHeaders(agentSecret), original.replace('balanced', 'maximum'));
    assert.equal(answer.status, 403, answer.text);
    assert.equal(fs.readFileSync(reviewerPath, 'utf8'), original);
    assert.deepEqual(journal().slice(rows).map(item => [item.action, item.target, item.result]), [
      ['settings.limits', 'agent-definition', 'refused'],
    ]);
    assert.ok(!JSON.stringify(journal().slice(rows)).includes('maximum'));
  });

  it('refuses a verified MAIN run that installs a changed resource group the same way', async () => {
    let mainInstallSecret = new TaskSecretStore({ dir: stateDir }).mint({ taskId: 'task-install-main', serverAssignedSlug: 'orchestrator' }).secret;
    setVerifiedRunLookup(taskId => (taskId === 'task-install-main' ? { runId: 'run-install-main', cardId: 'card-main', main: true } : null));
    let rows = journal().length;
    try {
      let answer = await install(agentHeaders(mainInstallSecret), original.replace('balanced', 'maximum'));
      assert.equal(answer.status, 403, answer.text);
      assert.equal(fs.readFileSync(reviewerPath, 'utf8'), original);
      let added = journal().slice(rows);
      assert.deepEqual(added.map(item => [item.action, item.target, item.result, item.caller.type]), [
        ['settings.limits', 'agent-definition', 'refused', 'agent_run'],
      ]);
      assert.equal(JSON.stringify(added).includes('maximum'), false);
      assert.equal(JSON.stringify(added).includes(mainInstallSecret), false);
    } finally {
      setVerifiedRunLookup(() => null);
    }
  });

  it('lets an agent run install harmless role text, recorded once as a plain write', async () => {
    let rows = journal().length;
    let edited = original.replace('Role text.', 'Installed role text.');
    let answer = await install(agentHeaders(agentSecret), edited);
    assert.equal(answer.status, 200, answer.text);
    assert.equal(fs.readFileSync(reviewerPath, 'utf8'), edited);
    assert.deepEqual(journal().slice(rows).map(item => [item.action, item.result]), [
      ['settings.write', 'accepted'],
    ]);
    fs.writeFileSync(reviewerPath, original);
  });

  it('lets the owner page install a changed resource group', async () => {
    let answer = await install(ownerWsHeaders(), original.replace('balanced', 'maximum'));
    assert.equal(answer.status, 200, answer.text);
    assert.match(fs.readFileSync(reviewerPath, 'utf8'), /maximum/);
    fs.writeFileSync(reviewerPath, original);
  });
});

describe('chat create and update over HTTP keep an agent run within its own limits', () => {
  let ownerChatId = null;

  before(() => {
    setVerifiedRunLookup(taskId => (taskId === 'task-agent'
      ? { runId: 'run-chat', cardId: 'card-chat', main: false, limits: { approvalMode: 'plan', resourceGroup: 'economy' } }
      : null));
  });

  after(() => {
    setVerifiedRunLookup(() => null);
  });

  function chatCount() {
    return graph().listChats().length;
  }

  function postJson(route, headers, payload) {
    return send({ method: 'POST', path: route, headers, body: JSON.stringify(payload) });
  }

  it('refuses an agent run that creates a chat above its approval mode, with no chat and one refused row', async () => {
    let chats = chatCount();
    let rows = journal().length;
    let answer = await postJson('/api/chats', agentHeaders(agentSecret), {
      name: BODY_MARKER,
      approvalMode: 'yolo',
    });
    assert.equal(answer.status, 403, answer.text);
    assert.equal(JSON.parse(answer.text).refusal.field, 'approval_mode');
    assert.equal(chatCount(), chats);
    assert.deepEqual(journal().slice(rows).map(item => [item.action, item.target, item.result, item.reason]), [
      ['settings.limits', 'chat:new', 'refused', 'approval_mode'],
    ]);
    assert.equal(JSON.stringify(journal().slice(rows)).includes(BODY_MARKER), false);
  });

  it('refuses an agent run that creates a chat in a foreign resource group', async () => {
    let chats = chatCount();
    let rows = journal().length;
    let answer = await postJson('/api/chats', agentHeaders(agentSecret), { name: 'foreign', resource_group: 'maximum' });
    assert.equal(answer.status, 403, answer.text);
    assert.equal(chatCount(), chats);
    assert.deepEqual(journal().slice(rows).map(item => [item.target, item.result, item.reason]), [
      ['chat:new', 'refused', 'resource_group'],
    ]);
  });

  it('lets an agent run create a chat at its own approval mode, with no journal row', async () => {
    let rows = journal().length;
    let answer = await postJson('/api/chats', agentHeaders(agentSecret), { name: 'inside', approval_mode: 'plan', resource_group: 'economy' });
    assert.equal(answer.status, 200, answer.text);
    assert.equal(graph().getChat(JSON.parse(answer.text).id).approval_mode, 'plan');
    assert.equal(journal().length, rows);
  });

  it('refuses an agent run that raises an existing chat, and leaves the chat unchanged', async () => {
    let created = await postJson('/api/chats', ownerHeaders(), { name: 'owner-chat', approval_mode: 'plan' });
    assert.equal(created.status, 200, created.text);
    ownerChatId = JSON.parse(created.text).id;
    let rows = journal().length;
    let answer = await postJson('/api/chats/update', agentHeaders(agentSecret), { id: ownerChatId, approval_mode: 'yolo' });
    assert.equal(answer.status, 403, answer.text);
    assert.equal(graph().getChat(ownerChatId).approval_mode, 'plan');
    assert.deepEqual(journal().slice(rows).map(item => [item.target, item.result, item.reason]), [
      [`chat:${ownerChatId}`, 'refused', 'approval_mode'],
    ]);
  });

  it('lets an agent run repeat the stored value of a chat, with no row', async () => {
    let rows = journal().length;
    let answer = await postJson('/api/chats/update', agentHeaders(agentSecret), { id: ownerChatId, approval_mode: 'plan' });
    assert.equal(answer.status, 200, answer.text);
    assert.equal(journal().length, rows);
  });

  it('lets the owner page raise a chat mode and an unknown secret keep today\'s behaviour', async () => {
    let owner = await postJson('/api/chats/update', ownerHeaders(), { id: ownerChatId, approval_mode: 'yolo' });
    assert.equal(owner.status, 200, owner.text);
    assert.equal(graph().getChat(ownerChatId).approval_mode, 'yolo');
    let unknown = await postJson('/api/chats/update', agentHeaders('not-a-minted-secret'), { id: ownerChatId, approval_mode: 'plan' });
    assert.equal(unknown.status, 200, unknown.text);
  });
});

describe('the owner page creates and splits cards and registers a project over the real server', () => {
  function postOwner(route, payload) {
    return send({ method: 'POST', path: route, headers: ownerHeaders(), body: JSON.stringify(payload) });
  }

  it('creates a card and splits it into a child card with the owner page', async () => {
    let created = await postOwner('/api/workflow-board/cards', {
      id: 'owner-split-parent',
      title: 'Owner parent',
      body: 'Owner work item.',
      projectId: 'site',
      acceptanceCriteria: ['Done'],
      columnId: 'in-progress',
      approvalMode: 'plan',
    });
    assert.equal(created.status, 200, created.text);
    assert.ok(graph().get('workflowCards/owner-split-parent'), 'card stored');
    let split = await postOwner('/api/workflow-board/decompose', {
      cardId: 'owner-split-parent',
      children: [{ id: 'owner-split-child', title: 'Owner child', acceptanceCriteria: ['Done'], approvalMode: 'plan' }],
    });
    assert.equal(split.status, 200, split.text);
    assert.ok(graph().get('workflowCards/owner-split-child'), 'child stored');
  });

  it('registers a project for the owner page', async () => {
    let projectPath = path.join(stateDir, 'project');
    let opened = await postOwner('/api/projects/open', { name: 'owner-project', path: projectPath });
    assert.equal(opened.status, 200, opened.text);
    assert.equal(JSON.parse(opened.text).ok, true);
  });
});

describe('config history rollback is a settings limit for an agent run', () => {
  it('refuses an agent run rollback with one refused row and no state change', async () => {
    let rows = journal().length;
    let before = snapshotOf('settings/agentPortal/activeResourceGroup');
    let answer = await send({ method: 'POST', path: '/api/settings/config-history/rollback', headers: agentHeaders(agentSecret), body: JSON.stringify({ id: 'missing', marker: BODY_MARKER }) });
    assert.equal(answer.status, 403, answer.text);
    assert.equal(snapshotOf('settings/agentPortal/activeResourceGroup'), before);
    assert.deepEqual(journal().slice(rows).map(item => [item.action, item.target, item.result]), [
      ['settings.limits', 'POST /api/settings/config-history/rollback', 'refused'],
    ]);
  });
});
