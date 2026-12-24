import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { ChatWsServer } from '../../src/node/proxy/chat-ws-server.js';
import { createOperationRoutes } from '../../src/node/server/routes/operation-routes.js';
import { createWorkflowBoardRoutes } from '../../src/node/server/routes/workflow-board-routes.js';
import { withCallerAudit } from '../../src/node/server/caller-audit.js';
import { CALLER_ACTIONS } from '../../src/node/server/caller-actions.js';
import { TASK_SECRET_HEADER, setVerifiedRunLookup } from '../../src/node/server/agent-identity-resolver.js';
import { getStateGraph } from '../../src/node/state-graph.js';
import { agentPrincipal, callerRefusal, daemonPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { getTaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';
import { MAIN_CALLER, contextOf } from './fixtures/main-rights.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';

const RUN = Object.freeze({
  type: 'agent_run',
  name: 'orchestrator',
  taskId: 'run-task',
  runId: null,
  main: false,
});
const OWNER = Object.freeze({ ...RUN, type: 'owner_page', name: 'owner', taskId: null });
const NOBODY = Object.freeze({ ...OWNER, type: 'unidentified', name: 'unidentified' });

let calls;
let sg;
let proxy;

function stopRows(graph = sg) {
  return Object.values(graph.get('workflowTransitions') ?? {})
    .filter(event => event.eventType === 'caller.action')
    .map(event => event.records?.[0] ?? event.sideEffects?.[0])
    .filter(row => row.action === 'task.stop')
    .map(row => [row.target, row.result, row.reason]);
}

function request(body, headers = {}) {
  let req = Object.assign(new EventEmitter(), { method: 'POST', url: '/', socket: { remoteAddress: '127.0.0.1' }, headers });
  process.nextTick(() => {
    req.emit('data', JSON.stringify(body));
    req.emit('end');
  });
  return req;
}

async function post(routes, route, body, headers) {
  let answer = { status: 200 };
  let res = {
    writeHead(status) {
      answer.status = status;
      res.statusCode = status;
    },
    end(text) {
      answer.body = text;
    },
  };
  await routes[route](request(body, headers), res);
  return { ...answer, body: JSON.parse(answer.body) };
}

function secretOf(taskId) {
  return { [TASK_SECRET_HEADER]: getTaskSecretStore().mint({ taskId, serverAssignedSlug: 'orchestrator' }).secret };
}

beforeEach(() => {
  calls = [];
  sg = getStateGraph();
  proxy = {
    projectRoot: '/tmp',
    requestFromChild: async (server, _method, params) => {
      calls.push([server, params.name, params.arguments?.task_id]);
      return { content: [{ type: 'text', text: 'ok' }] };
    },
    addServer: name => calls.push(['add', name]),
    removeServer: name => calls.push(['remove', name]),
  };
  sg.commit([
    { op: 'set', path: 'tasks/run-task', value: { status: 'running', projectId: 'site' } },
    { op: 'set', path: 'tasks/own', value: { status: 'running', projectId: 'site' } },
    { op: 'set', path: 'tasks/foreign', value: { status: 'running', projectId: 'other' } },
    { op: 'delete', path: 'workflowTransitions' },
  ], 'test');
});

afterEach(() => setVerifiedRunLookup(() => null));

describe('POST /api/mcp-call', () => {
  let callTool = (name, taskId, headers, serverName = 'agent-pool') => post(createOperationRoutes({ proxyManager: proxy, projectRoot: '/tmp', stateGraph: sg }),
    'POST /api/mcp-call', { serverName, method: 'tools/call', params: { name, arguments: { task_id: taskId } } }, headers);

  it('refuses a run that cancels or finishes a task of another project, and records it', async () => {
    let headers = secretOf('run-task');
    for (let name of ['cancel_task', 'finish_task']) {
      assert.equal((await callTool(name, 'foreign', headers)).status, 403);
      assert.equal((await callTool(name, ['foreign'], headers)).status, 403);
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(stopRows().filter(row => row[0] === 'task:foreign'), Array(2).fill(['task:foreign', 'refused', 'other_project']));
    assert.equal((await callTool('cancel_task', 'own', headers)).status, 200);
    assert.deepEqual(stopRows().at(-1), ['task:own', 'accepted', null]);
  });

  it('offers no other stopping tool and no other name of the server', async () => {
    for (let name of ['suspend_task', 'cancel_pipeline', 'release_slot', 'wake_task']) assert.equal((await callTool(name, 'own', secretOf('run-task'))).status, 403, name);
    for (let server of ['pool-copy', 'Agent-Pool', 'agent-pool ']) assert.equal((await callTool('cancel_task', 'own', secretOf('run-task'), server)).status, 403, server);
    assert.deepEqual(calls, []);
  });

  it('serves a local tool without a secret and MAIN as before', async () => {
    assert.equal((await callTool('cancel_task', 'foreign', {})).status, 200);
    assert.deepEqual(stopRows(), []);
    setVerifiedRunLookup(() => ({ runId: 'run-main', cardId: 'card-main', main: true }));
    assert.equal((await callTool('finish_task', 'foreign', secretOf('main-task'))).status, 200);
    assert.equal(calls.length, 2);
  });
});

describe('the server that runs the tasks', () => {
  it('is replaced or removed by the owner or MAIN, not by another run', async () => {
    let routes = withCallerAudit(createOperationRoutes({ proxyManager: proxy, projectRoot: '/tmp', stateGraph: sg }), CALLER_ACTIONS, () => sg);
    let remove = (name, headers) => post(routes, 'POST /api/marketplace/remove', { name }, headers);
    let replace = headers => post(routes, 'POST /api/marketplace/install-custom', { name: 'agent-pool', command: 'true' }, headers);
    assert.equal((await remove('agent-pool', secretOf('run-task'))).status, 403);
    assert.equal((await replace(secretOf('run-task'))).status, 403);
    assert.deepEqual(calls, []);
    assert.equal((await remove('other-server', secretOf('run-task'))).status, 200);
    assert.equal((await remove('agent-pool', {})).status, 200);
  });

  it('is restarted or drained by the own turn of MAIN only', () => {
    for (let action of ['process.restart', 'process.agent_pool', 'continuity.drain']) {
      assert.equal(typeof callerRefusal(RUN, action), 'string', action);
      assert.equal(callerRefusal(MAIN_CALLER, action), null, action);
      assert.equal(callerRefusal(OWNER, action), null, action);
      assert.equal(callerRefusal(NOBODY, action), null, action);
    }
  });
});

describe('the chat socket and the chat run route', () => {
  let chatId;
  let server;
  let socket;

  beforeEach(() => {
    chatId = sg.createChat({ name: 'Foreign' }, 'test').id;
    sg.updateChatTask(chatId, 'foreign');
    server = new ChatWsServer(proxy);
    socket = {
      readyState: 1,
      sent: [],
      send(text) {
        this.sent.push(JSON.parse(text));
      },
    };
  });

  it('refuses the cancel of a foreign task and says so', async () => {
    await server._handleChatCancel(socket, { chatId }, contextOf(RUN));
    assert.deepEqual(calls, []);
    assert.equal(socket.sent[0].method, 'chat.error');
    assert.equal((await server.runCommand('cancel', { chatId, taskId: 'foreign' }, contextOf(RUN))).ok, false);
    assert.deepEqual(stopRows(), Array(2).fill(['task:foreign', 'refused', 'other_project']));
  });

  it('sends nothing again when the stop of a restart is refused', async () => {
    await server._handleChatRestart(socket, { chatId, prompt: 'Again' }, contextOf(RUN));
    assert.equal((await server.runCommand('restart', { chatId, taskId: 'foreign', prompt: 'Again' }, contextOf(RUN))).ok, false);
    assert.deepEqual(calls, []);
    assert.equal(stopRows().length, 2);
  });

  it('lets no run map its task to a chat it does not run in', async () => {
    await server._handleChatResume(socket, { chatId, taskId: 'run-task' }, contextOf(RUN));
    assert.equal(server.taskChatMap.has('run-task'), false);
    assert.deepEqual(calls, []);
  });

  it('cancels for the owner, a local tool, MAIN and a run of the project', async () => {
    for (let caller of [OWNER, NOBODY, MAIN_CALLER]) await server._handleChatCancel(socket, { chatId }, contextOf(caller));
    await server._handleChatCancel(socket, { chatId });
    await server._handleChatCancel(socket, { chatId, taskId: 'own' }, contextOf(RUN));
    assert.deepEqual(calls.map(call => call[2]), ['foreign', 'foreign', 'foreign', 'foreign', 'own']);
  });
});

describe('workflow board control', () => {
  let board;
  let stops;

  beforeEach(() => {
    board = createBoardHarness();
    stops = [];
    let request = board.pool.proxy.requestFromChild;
    board.pool.proxy.requestFromChild = async (server, method, params) => {
      if (/^(cancel|finish|suspend)_task$/.test(params?.name)) stops.push([params.name, params.arguments.task_id]);
      return request(server, method, params);
    };
    addCard('card-own', 'site', 'own');
    addCard('card-foreign', 'other', 'foreign');
    board.sg.commit([{ op: 'set', path: 'tasks/run-task', value: { status: 'running', projectId: 'site' } }], 'test');
  });

  afterEach(async () => {
    await board.close();
    board.remove();
  });

  function addCard(id, projectId, taskId) {
    board.readyCard(id, { projectId });
    board.sg.commit([
      { op: 'set', path: `workflowRuns/run-${id}`, value: { id: `run-${id}`, cardId: id, boardId: board.board.id, status: 'running', taskIds: [taskId] } },
      { op: 'set', path: `tasks/${taskId}`, value: { status: 'running', projectId, workflowCardId: id, workflowRunId: `run-${id}` } },
    ], 'test');
  }

  let agent = caller => ({ ...contextOf(caller), principal: agentPrincipal({ slug: caller.name }) });
  let control = (cardId, action, context) => board.service.controlWorkItem({ cardId, action }, context);

  for (let action of ['pause', 'stop', 'cancel']) {
    it(`refuses ${action} of a card another project runs, and records it`, async () => {
      let result = await control('card-foreign', action, agent(RUN));
      assert.equal(result.ok, false);
      assert.deepEqual(stops, []);
      assert.equal(board.runOf('card-foreign').status, 'running');
      assert.deepEqual(stopRows(board.sg), [['card:card-foreign', 'refused', 'other_project']]);
      assert.equal((await control('card-own', action, agent(RUN))).ok, true);
      assert.deepEqual(stopRows(board.sg).at(-1), ['card:card-own', 'accepted', null]);
      assert.equal(stops.length, 1);
    });
  }

  it('is not fooled by a project or task ids written to the card', async () => {
    board.service.updateWorkItem({ cardId: 'card-foreign', patch: { projectId: 'site' } }, agent(RUN));
    assert.equal((await control('card-foreign', 'cancel', agent(RUN))).ok, false);
    let card = board.service.getCard('card-own');
    board.sg.merge('workflowCards/card-own', { entityRefs: { ...card.entityRefs, taskIds: ['foreign'] } }, 'test');
    assert.equal((await control('card-own', 'cancel', agent(RUN))).ok, true);
    assert.deepEqual(stops, [['cancel_task', 'own']]);
  });

  it('refuses a board pause and the owner controls before any card changes', async () => {
    for (let action of ['pause', 'stop']) assert.equal((await board.service.controlWorkflowBoard({ action }, agent(RUN))).ok, false);
    let version = board.service.getCard('card-foreign').version;
    for (let [action, params] of [['pause_branch', {}], ['amend_scope', { title: 'New' }], ['handoff', {}]]) {
      let result = await board.service.ownerControls.apply({ cardId: 'card-foreign', action, params, commandId: action, expectedVersion: version }, agent(RUN));
      assert.deepEqual([result.ok, result.reason], [false, 'not_permitted'], action);
    }
    assert.deepEqual(stops, []);
    assert.equal(board.service.getCard('card-foreign').version, version);
    assert.equal(board.service.getCard('card-own').version, version);
  });

  it('decides the HTTP route by the secret of the request', async () => {
    let routes = createWorkflowBoardRoutes({ proxyManager: { ...board.pool.proxy, workflowBoardService: board.service }, stateGraph: board.sg });
    let send = (cardId, headers) => post(routes, 'POST /api/workflow-board/control', { cardId, action: 'cancel' }, headers);
    assert.equal((await send('card-foreign', secretOf('run-task'))).body.result.ok, false);
    assert.deepEqual(stops, []);
    assert.equal((await send('card-foreign', {})).body.result.ok, true);
    assert.deepEqual(stops, [['cancel_task', 'foreign']]);
  });

  it('stops for MAIN, the owner and the system as before', async () => {
    let system = { principal: daemonPrincipal() };
    let owner = { ...contextOf(OWNER), principal: humanPrincipal() };
    assert.equal((await control('card-foreign', 'pause', system)).ok, true);
    assert.equal((await control('card-own', 'cancel', owner)).ok, true);
    assert.equal((await control('card-foreign', 'cancel', agent(MAIN_CALLER))).ok, true);
    assert.deepEqual(stops, [['suspend_task', 'foreign'], ['cancel_task', 'own'], ['cancel_task', 'foreign']]);
  });
});
