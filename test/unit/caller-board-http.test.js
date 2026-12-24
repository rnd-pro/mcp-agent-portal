import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardRoutes } from '../../src/node/server/routes/workflow-board-routes.js';
import { TaskSecretStore, _resetTaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';
import { TASK_SECRET_HEADER } from '../../src/node/server/agent-identity-resolver.js';

function makeReq(url, body, headers = {}) {
  let req = new EventEmitter();
  req.method = 'POST';
  req.url = url;
  req.socket = { remoteAddress: '127.0.0.1' };
  req.headers = { ...headers };
  req.destroy = (err) => req.emit('error', err);
  process.nextTick(() => {
    req.emit('data', JSON.stringify(body));
    req.emit('end');
  });
  return req;
}

function makeRes() {
  return {
    status: null,
    body: '',
    writeHead(status) {
      this.status = status;
    },
    end(body = '') {
      this.body = body;
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}

describe('board writes name their caller from the request, never from the payload', () => {
  let tmpDir;
  let saved;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caller-board-http-'));
    saved = {
      ledger: process.env.AGENT_POOL_LEDGER_DIR,
      memory: process.env.AGENT_PORTAL_MEMORY_ROOT,
    };
    process.env.AGENT_POOL_LEDGER_DIR = tmpDir;
    process.env.AGENT_PORTAL_MEMORY_ROOT = path.join(tmpDir, '.agent-portal');
    _resetTaskSecretStore();
  });

  afterEach(() => {
    _resetTaskSecretStore();
    for (let [name, value] of [['AGENT_POOL_LEDGER_DIR', saved.ledger], ['AGENT_PORTAL_MEMORY_ROOT', saved.memory]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeRoutes() {
    let sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    let idSeq = 0;
    return createWorkflowBoardRoutes({
      stateGraph: sg,
      now: () => 3000,
      makeId: (prefix) => `${prefix}-http-${++idSeq}`,
      projectRoot: tmpDir,
    });
  }

  function mintSecret(taskId) {
    return new TaskSecretStore({ dir: tmpDir }).mint({ taskId, serverAssignedSlug: 'implementer' }).secret;
  }

  const BODY = {
    id: 'http-card',
    title: 'Board write over HTTP',
    owner: 'orchestrator',
    acceptanceCriteria: ['Done'],
    approvalMode: 'yolo',
    metadata: { mainRequest: true, callerStamps: { createdBy: { type: 'owner_page', name: 'owner' } } },
  };

  it('a valid task secret is recorded as an agent run and cannot grant rights or MAIN', async () => {
    let routes = makeRoutes();
    let secret = mintSecret('task-http-agent');
    let res = makeRes();
    await routes['POST /api/workflow-board/cards'](makeReq('/api/workflow-board/cards', BODY, { [TASK_SECRET_HEADER]: secret }), res);
    assert.equal(res.status, 200, res.body);
    let result = res.json();
    assert.equal(result.card.approvalMode ?? null, null);
    assert.ok(result.deniedRightsFields.includes('approvalMode'));
    assert.notEqual(result.card.metadata.mainRequest, true);
    assert.equal(result.card.metadata.callerStamps.createdBy.type, 'agent_run');
    assert.equal(result.card.metadata.callerStamps.createdBy.name, 'implementer');
  });

  it('an unresolved secret is recorded as unidentified, not as the owner', async () => {
    let routes = makeRoutes();
    let res = makeRes();
    await routes['POST /api/workflow-board/cards'](makeReq('/api/workflow-board/cards', { ...BODY, id: 'http-unknown' }, { [TASK_SECRET_HEADER]: 'not-a-minted-secret' }), res);
    assert.equal(res.status, 200, res.body);
    let result = res.json();
    assert.equal(result.card.metadata.callerStamps.createdBy.type, 'unidentified');
    assert.notEqual(result.card.metadata.mainRequest, true);
  });
});
