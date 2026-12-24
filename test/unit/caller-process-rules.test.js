// The HTTP routes that end, restart or prepare a replacement of the Portal, asked with real task secrets and stored
// runs. The route handlers are stubs: nothing restarts, drains or stages here.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { CALLER_ACTIONS } from '../../src/node/server/caller-actions.js';
import { withCallerAudit } from '../../src/node/server/caller-audit.js';
import { TASK_SECRET_HEADER, setVerifiedRunLookup } from '../../src/node/server/agent-identity-resolver.js';
import { getTaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';

const DESKTOP = '/api/runtime/continuity/desktop/';

let board;
let reached;
let routes;

beforeEach(() => {
  board = createBoardHarness();
  reached = [];
  let card = (id, fields) => ({
    op: 'set',
    path: `workflowCards/${id}`,
    value: { id, boardId: board.board.id, columnId: 'ready', title: id, version: 1, ...fields },
  });
  let run = (id, cardId, projectOrchestrator) => ({
    op: 'set',
    path: `workflowRuns/run-${id}`,
    value: { id: `run-${id}`, cardId, boardId: board.board.id, status: 'running', taskIds: [`task-${id}`], projectOrchestrator },
  });
  board.sg.commit([
    card('card-main', { metadata: { mainRequest: true } }),
    card('card-site', { projectId: 'site', metadata: {} }),
    run('main', 'card-main', 'main'),
    run('main-worker', 'card-main', null),
    run('site', 'card-site', 'site-key'),
  ], 'test');
  let paths = ['/api/restart', '/api/runtime/continuity/drain', '/api/runtime/continuity/release', ...['discover', 'plan', 'defer', 'status'].map(name => DESKTOP + name)];
  let stubs = Object.fromEntries(paths.map(path => [`POST ${path}`, (_req, res) => {
    reached.push(path);
    res.writeHead(200);
    res.end('{}');
  }]));
  routes = withCallerAudit(stubs, CALLER_ACTIONS, () => board.sg);
});

afterEach(async () => {
  await board.close();
  board.remove();
  setVerifiedRunLookup(() => null);
});

async function post(path, taskId) {
  let headers = taskId ? { [TASK_SECRET_HEADER]: getTaskSecretStore().mint({ taskId, serverAssignedSlug: 'orchestrator' }).secret } : {};
  let req = Object.assign(new EventEmitter(), { method: 'POST', url: path, headers, socket: { remoteAddress: '127.0.0.1' } });
  let res = {
    statusCode: 200,
    writeHead(status) {
      this.statusCode = status;
    },
    end() {},
  };
  await routes[`POST ${path}`](req, res);
  return res.statusCode;
}

function rows() {
  return Object.values(board.sg.get('workflowTransitions') ?? {})
    .filter(event => event.eventType === 'caller.action')
    .map(event => event.records?.[0] ?? event.sideEffects?.[0])
    .map(row => [row.action, row.target, row.result, row.caller.taskId]);
}

describe('restart, drain and release over HTTP', () => {
  for (let [path, action] of [['/api/restart', 'process.restart'], ['/api/runtime/continuity/drain', 'continuity.drain'], ['/api/runtime/continuity/release', 'continuity.release']]) {
    it(`${action} is open to the own turn of MAIN, not to a worker on its card or a project orchestrator`, async () => {
      for (let task of ['task-main-worker', 'task-site']) assert.equal(await post(path, task), 403, task);
      assert.deepEqual(reached, []);
      assert.equal(await post(path, 'task-main'), 200);
      assert.equal(await post(path, null), 200);
      assert.deepEqual(rows().map(row => [row[0], row[2]]), ['refused', 'refused', 'accepted', 'accepted'].map(result => [action, result]));
    });
  }
});

describe('the desktop update routes', () => {
  for (let name of ['discover', 'plan', 'defer']) {
    it(`refuses ${name} for every agent run, MAIN included, and records it`, async () => {
      for (let task of ['task-main', 'task-main-worker', 'task-site']) assert.equal(await post(DESKTOP + name, task), 403, task);
      assert.deepEqual(reached, []);
      assert.deepEqual(rows(), ['task-main', 'task-main-worker', 'task-site'].map(task => ['process.replace', `desktop.${name}`, 'refused', task]));
      assert.equal(await post(DESKTOP + name, null), 200);
    });
  }

  it('keeps the status readable', async () => {
    assert.equal(await post(`${DESKTOP}status`, 'task-site'), 200);
    assert.deepEqual(rows(), []);
  });
});
