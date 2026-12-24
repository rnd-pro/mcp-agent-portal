// A run holds the task its caller is resolved from, so an agent run never supplies the identity of a run it starts.
// The HTTP routes are asked with real task secrets; the board, its run records and the caller lookup are the real ones.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { createWorkflowBoardRoutes } from '../../src/node/server/routes/workflow-board-routes.js';
import { TASK_SECRET_HEADER, setVerifiedRunLookup, verifiedToolContext } from '../../src/node/server/agent-identity-resolver.js';
import { handleMainRightsTool } from '../../src/node/proxy/main-rights-tools.js';
import { getTaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';

const MAIN_CARD = 'card-main';
const FOREIGN = Object.freeze({
  leaseOwner: 'forged-owner',
  runId: 'forged-run',
  admissionId: 'forged-admission',
});

let board;
let routes;

beforeEach(() => {
  board = createBoardHarness();
  routes = createWorkflowBoardRoutes({ proxyManager: { ...board.pool.proxy, workflowBoardService: board.service }, stateGraph: board.sg });
  let card = (id, columnId, fields) => ({
    op: 'set',
    path: `workflowCards/${id}`,
    value: {
      ...board.readyCard(id, { columnId }),
      ...fields,
    },
  });
  board.sg.commit([
    card(MAIN_CARD, 'ready', { projectId: null, metadata: { mainRequest: true } }),
    card('card-worker', 'ready', {}),
    { op: 'set', path: 'workflowRuns/run-worker', value: { id: 'run-worker', cardId: 'card-worker', boardId: board.board.id, status: 'running', taskIds: ['task-worker'], projectOrchestrator: null } },
    { op: 'set', path: 'tasks/task-worker', value: { status: 'running', projectId: 'site' } },
    { op: 'set', path: 'tasks/task-chat', value: { status: 'running' } },
  ], 'test');
});

afterEach(async () => {
  await board.close();
  board.remove();
  setVerifiedRunLookup(() => null);
});

function secretOf(taskId, slug) {
  return getTaskSecretStore().mint({ taskId, serverAssignedSlug: slug }).secret;
}

async function post(path, body, secret = null) {
  let req = Object.assign(new EventEmitter(), {
    method: 'POST',
    url: path,
    headers: secret ? { [TASK_SECRET_HEADER]: secret } : {},
    socket: { remoteAddress: '127.0.0.1' },
  });
  let answer;
  let res = {
    statusCode: 200,
    writeHead() {},
    end(text) {
      answer = JSON.parse(text);
    },
  };
  process.nextTick(() => {
    req.emit('data', JSON.stringify(body));
    req.emit('end');
  });
  await routes[`POST ${path}`](req, res);
  return answer;
}

async function mainRights(secret) {
  let answer = await handleMainRightsTool(board.sg, { action: 'list' }, verifiedToolContext(secret), {});
  return JSON.parse(answer.content[0].text);
}

const CALLERS = [
  ['a worker of a project card', 'task-worker', 'backend-engineer'],
  ['a chat run without a card', 'task-chat', 'orchestrator'],
];

describe('an agent run that starts the card of MAIN', () => {
  for (let [who, taskId, slug] of CALLERS) {
    for (let field of ['taskIds', 'task_ids']) {
      it(`${who} stays outside MAIN with its own task in ${field}`, async () => {
        let secret = secretOf(taskId, slug);
        let { result } = await post('/api/workflow-board/orchestrate', { cardId: MAIN_CARD, force: true, [field]: [taskId] }, secret);
        assert.equal(result.run?.projectOrchestrator, 'main', 'the turn of MAIN itself started');
        assert.equal(verifiedToolContext(secret).freshCaller().main, false);
        assert.equal((await mainRights(secret)).ok, false);
        assert.equal(board.runOf(MAIN_CARD).taskIds.includes(taskId), false);
      });
    }
  }
});

describe('the identity fields of a started run', () => {
  let starts = {
    orchestrate: body => ['/api/workflow-board/orchestrate', { cardId: 'card-site', force: true, ...body }],
    transition: body => ['/api/workflow-board/transition', { cardId: 'card-site', toColumnId: 'ready', ...body }],
    create: body => ['/api/workflow-board/cards', { id: 'card-new', title: 'New', projectId: 'site', columnId: 'ready', owner: 'orchestrator', acceptanceCriteria: ['Done'], ...body }],
  };
  let snake = ({ leaseOwner, runId, admissionId }) => ({ lease_owner: leaseOwner, run_id: runId, admission_id: admissionId, task_ids: ['task-worker'] });

  for (let name of Object.keys(starts)) {
    for (let [spelling, fields] of [['camel case', { ...FOREIGN, taskIds: ['task-worker'] }], ['snake case', snake(FOREIGN)]]) {
      it(`come from the server for ${name} in ${spelling}`, async () => {
        board.readyCard('card-site', { columnId: name === 'transition' ? 'backlog' : 'ready' });
        // A transition refuses a run id that is not the caller's own run, so that field is not sent there.
        let { runId, ...sent } = fields;
        let [path, body] = starts[name](name === 'transition' ? sent : fields);
        let answer = await post(path, body, secretOf('task-worker', 'backend-engineer'));
        let run = board.runOf(body.cardId ?? body.id);
        assert.ok(run, JSON.stringify(answer).slice(0, 1500));
        assert.equal(run.taskIds.includes('task-worker'), false);
        assert.notEqual(run.id, FOREIGN.runId);
        assert.notEqual(run.leaseOwner, FOREIGN.leaseOwner);
        assert.notEqual(run.admissionId, FOREIGN.admissionId);
        assert.notEqual(board.pool.calls.at(-1).admission_id, FOREIGN.admissionId);
        assert.notEqual(board.sg.get(`workflowLeases/${run.cardId}`)?.leaseOwner, FOREIGN.leaseOwner);
      });
    }
  }

  it('leave the stage to the board, so the run keeps the guard of its stage', async () => {
    board.readyCard('card-site');
    await post('/api/workflow-board/orchestrate', { cardId: 'card-site', force: true, action: 'execute' }, secretOf('task-worker', 'backend-engineer'));
    assert.equal(board.runOf('card-site').projectOrchestrator !== null, true);
    assert.equal(board.pool.calls.at(-1).route.stage, 'orchestrate');
  });

  it('stay open to the owner and to internal calls', async () => {
    board.readyCard('card-site');
    let { result } = await post('/api/workflow-board/orchestrate', { cardId: 'card-site', force: true, taskIds: ['task-known'], runId: 'run-known' });
    assert.equal(result.run.id, 'run-known');
    assert.equal(result.run.taskIds.includes('task-known'), true);
  });
});
