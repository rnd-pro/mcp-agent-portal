import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { createWorkflowBoardRoutes } from '../../src/node/server/routes/workflow-board-routes.js';
import { getStateGraph } from '../../src/node/state-graph.js';
import { withCallerAudit } from '../../src/node/server/caller-audit.js';
import { CALLER_ACTIONS } from '../../src/node/server/caller-actions.js';
import { TaskSecretStore, _resetTaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';

const CONTROL = 'POST /api/workflow-board/card/controls/apply';
const CANDIDATE = { commit: 'abcdef1', releaseDir: '/releases/abcdef1' };
const TASK_SECRET_HEADER = 'x-agent-portal-task-secret';

let stateDir;
let previousLedgerDir;
let harness;
let server;
let port;
let routes;
let audited;
let agentSecret;
let activations;
let activator;

function activatorStub() {
  return {
    refusal: () => null,
    plan: () => ({ steps: [] }),
    start: (args) => {
      activations.push(args);
      return { ok: true, activationId: `act-${activations.length}` };
    },
  };
}

function callerRows() {
  let rows = [];
  for (let event of Object.values(getStateGraph().get('workflowTransitions') || {})) {
    if (event?.eventType !== 'caller.action') continue;
    rows.push(event.records?.[0] ?? event.sideEffects?.[0]);
  }
  return rows.filter(row => row?.type === 'caller-action');
}

function rowsFor(action) {
  return callerRows().filter(row => row.action === action);
}

function rowsSince(action, before) {
  return rowsFor(action).slice(before);
}

function send(route, { secret, owner = false, body }) {
  let headers = { 'content-type': 'application/json' };
  if (owner) Object.assign(headers, { origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' });
  if (secret) headers[TASK_SECRET_HEADER] = secret;
  let [method, target] = route.split(' ');
  let payload = JSON.stringify(body ?? {});
  return new Promise((resolve, reject) => {
    let req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: target,
      headers: { host: `127.0.0.1:${port}`, 'content-length': String(Buffer.byteLength(payload)), ...headers },
    }, (res) => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

before(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caller-policy-rows-'));
  previousLedgerDir = process.env.AGENT_POOL_LEDGER_DIR;
  process.env.AGENT_POOL_LEDGER_DIR = stateDir;
  _resetTaskSecretStore();
  agentSecret = new TaskSecretStore({ dir: stateDir }).mint({ taskId: 'task-policy', serverAssignedSlug: 'implementer' }).secret;
});

after(() => {
  _resetTaskSecretStore();
  if (previousLedgerDir === undefined) delete process.env.AGENT_POOL_LEDGER_DIR;
  else process.env.AGENT_POOL_LEDGER_DIR = previousLedgerDir;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(async () => {
  activations = [];
  activator = activatorStub();
  harness = createBoardHarness({ runtimeActivation: () => activator });
  harness.readyCard('ready-card', { metadata: { runtimeCandidate: CANDIDATE } });
  routes = createWorkflowBoardRoutes({ workflowService: harness.service, proxyManager: harness.pool.proxy });
  audited = withCallerAudit(routes, CALLER_ACTIONS, () => getStateGraph());
  server = http.createServer((req, res) => {
    let handler = audited[`${req.method} ${req.url}`];
    if (!handler) {
      res.writeHead(404).end();
      return;
    }
    handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

afterEach(async () => {
  await new Promise(resolve => server.close(resolve));
  await harness.close();
  harness.remove();
});

function controlBody(extra = {}) {
  return {
    cardId: 'ready-card',
    action: 'activate_runtime',
    commandId: crypto.randomUUID(),
    expectedVersion: harness.service.getCard('ready-card').version,
    params: {},
    ...extra,
  };
}

describe('activate_runtime is a process replacement under the caller rules', () => {
  it('refuses an agent run before the activator is called and records one refused row', async () => {
    let before = rowsFor('process.replace').length;
    let answer = await send(CONTROL, { secret: agentSecret, body: controlBody() });
    assert.equal(answer.status, 403);
    assert.deepEqual(activations, []);
    let rows = rowsSince('process.replace', before);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].result, 'refused');
    assert.equal(rows[0].caller.type, 'agent_run');
    assert.equal(rows[0].target, 'runtime.activate');
  });

  it('starts for the owner page and records the owner type on an accepted row', async () => {
    let before = rowsFor('process.replace').length;
    let answer = await send(CONTROL, { owner: true, body: controlBody() });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.ok, true);
    assert.equal(activations.length, 1);
    let rows = rowsSince('process.replace', before);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].result, 'accepted');
    assert.equal(rows[0].caller.type, 'owner_page');
  });

  it('starts for an unidentified program with its own type, not the owner page', async () => {
    let answer = await send(CONTROL, { body: controlBody() });
    assert.equal(answer.status, 200);
    assert.equal(activations.length, 1);
    let rows = rowsFor('process.replace');
    assert.equal(rows.at(-1).caller.type, 'unidentified');
    assert.equal(rows.at(-1).result, 'accepted');
  });

  it('records a stale command as not accepted and does not start the activator', async () => {
    let before = rowsFor('process.replace').length;
    let answer = await send(CONTROL, { owner: true, body: controlBody({ expectedVersion: -1 }) });
    assert.equal(answer.status, 409);
    assert.equal(answer.body.status, 'stale');
    assert.deepEqual(activations, []);
    let rows = rowsSince('process.replace', before);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].result, 'failed');
    assert.equal(rows[0].reason, 'HTTP 409');
  });

  it('leaves other card controls outside the process rule', async () => {
    let before = rowsFor('process.replace').length;
    let answer = await send(CONTROL, { secret: agentSecret, body: controlBody({ action: 'request_audit' }) });
    assert.notEqual(answer.status, 403);
    assert.equal(rowsFor('process.replace').length, before);
  });
});

describe('held and blocked board verdicts are recorded as refused', () => {
  let policy = (route, body, extra = {}) => send(`POST /api/workflow-board/${route}`, { ...extra, body });

  it('records a pending policy write from an agent as one refused row, with its reason code', async () => {
    let answer = await policy('columns/update', { columnId: 'ready', patch: { approvalMode: 'yolo' } }, { secret: agentSecret });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.result.ok, false);
    let rows = rowsFor('settings.write');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].result, 'refused');
    assert.match(rows[0].reason, /^(pending_approval|blocked)$/);
  });

  it('records an owner policy write as one accepted row', async () => {
    let answer = await policy('columns/update', { columnId: 'ready', patch: { title: 'Ready' } }, { owner: true });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.result.ok, true);
    let rows = rowsFor('settings.write');
    assert.equal(rows.at(-1).result, 'accepted');
  });

  it('records a handler error as failed, not accepted', async () => {
    let answer = await policy('columns/update', { columnId: 'no-such-column' }, { owner: true });
    assert.ok(answer.status >= 400);
    let rows = rowsFor('settings.write');
    assert.equal(rows.at(-1).result, 'failed');
  });
});

describe('an agent transition over HTTP keeps the card limits', () => {
  it('refuses a wider mode, moves nothing and starts nothing', async () => {
    harness.readyCard('http-move', { approvalMode: 'plan', columnId: 'backlog' });
    let before = harness.pool.calls.length;
    let answer = await send('POST /api/workflow-board/transition', {
      secret: agentSecret,
      body: { cardId: 'http-move', toColumnId: 'ready', approval_mode: 'yolo' },
    });
    assert.equal(answer.body.result.ok, false);
    assert.equal(answer.body.result.reason, 'limit_refused');
    assert.equal(harness.service.getCard('http-move').columnId, 'backlog');
    assert.equal(harness.pool.calls.length, before);
  });
});
