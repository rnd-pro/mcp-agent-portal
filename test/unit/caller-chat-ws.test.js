import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createProjectRoutes } from '../../src/node/server/api-routes-projects.js';
import { isWorkingChat } from '../../src/node/orchestration/chat-access.js';
import { _routeToolCall } from '../../src/node/server/web-server.js';
import { ChatWsServer } from '../../src/node/proxy/chat-ws-server.js';
import { resumeChatTool } from '../../src/node/proxy/mcp-multiplexer.js';
import { getStateGraph } from '../../src/node/state-graph.js';
import { getTaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';
import { setVerifiedRunLookup, TASK_SECRET_HEADER } from '../../src/node/server/agent-identity-resolver.js';

const AGENT_CALLER = { type: 'agent_run', name: 'backend-engineer', taskId: 'task-ws-agent', runId: 'run-ws', main: false };

let childCalls;
let server;

beforeEach(() => {
  childCalls = 0;
  server = new ChatWsServer({
    projectRoot: '/tmp',
    requestFromChild: async () => {
      childCalls += 1;
      return {};
    },
  });
  setVerifiedRunLookup(taskId => (taskId === 'task-ws-agent'
    ? { runId: 'run-ws', cardId: 'card-ws', main: false, limits: { approvalMode: 'plan', resourceGroup: 'economy' } }
    : null));
});

afterEach(() => {
  setVerifiedRunLookup(() => null);
});

function limitRows(sg) {
  return Object.values(sg.get('workflowTransitions') ?? {})
    .filter(event => event?.eventType === 'caller.action')
    .map(event => event.records?.[0] ?? event.sideEffects?.[0])
    .filter(row => row?.action === 'settings.limits');
}

describe('a chat send from an identified agent run keeps its chat within its limits', () => {
  it('refuses a chat turn above the card approval mode before any task starts', async () => {
    let sg = getStateGraph();
    let { id: chatId } = sg.createChat({ name: 'ws-limit', approval_mode: 'plan' }, 'test');
    let result = await server._handleChatSend(null, { chatId, prompt: 'work', approval_mode: 'yolo' }, { caller: AGENT_CALLER });
    assert.equal(result.ok, false);
    assert.equal(result.refusal.field, 'approval_mode');
    assert.equal(childCalls, 0);
    assert.equal(sg.getChat(chatId).approval_mode, 'plan');
    let rows = limitRows(sg).filter(row => row.target === `chat:${chatId}`);
    assert.deepEqual(rows.map(row => [row.result, row.reason]), [['refused', 'approval_mode']]);
  });

});

describe('what a chat keeps of the caller that wrote it', () => {
  const FILE = 'owner-brief-document-0001';
  const LINK = `https://docs.google.com/document/d/${FILE}/edit`;
  const OWNER_CALLER = {
    type: 'owner_page',
    name: 'owner',
  };
  let worker = {
    verifiedSlug: 'backend-engineer',
    verifiedTaskId: 'task-ws-agent',
    verifiedScope: {
      schema: 'task-scope/v1',
      fingerprint: 'f1',
      stage: 'execute',
      working: true,
    },
    caller: AGENT_CALLER,
  };

  it('records the files the owner links, and nothing from an agent that writes to the same chat', async () => {
    let sg = getStateGraph();
    let { id: chatId } = sg.createChat({ name: 'links', approval_mode: 'plan' }, 'test');
    let ownerLinks = () => sg.get(`chatAccess/${chatId}`)?.ownerLinks;
    let taskId = '11111111-2222-4333-8444-666666666666';
    server.mcpProxy.requestFromChild = async () => ({
      content: [],
      structuredContent: {
        taskId,
      },
    });
    let send = (params, caller) => server._handleChatSend(null, { chatId, prompt: `Goal ${LINK}\n\nGo on.`, ...params }, { caller });
    assert.equal((await send({ ownerText: LINK }, { ...AGENT_CALLER })).ok, true);
    assert.equal(ownerLinks(), undefined);
    assert.equal(sg.get(`tasks/${taskId}`)?.ownerChatId, undefined);
    assert.equal((await send({}, OWNER_CALLER)).ok, true);
    assert.equal(ownerLinks(), undefined, 'an older page does not say what the owner typed');
    await send({ ownerText: 'Go on.' }, OWNER_CALLER);
    assert.equal(ownerLinks(), undefined, 'a link of the goal or a queued message in the prompt');
    await send({ ownerText: `Read ${LINK}` }, OWNER_CALLER);
    assert.deepEqual(ownerLinks(), [FILE]);
    assert.equal(sg.get(`tasks/${taskId}`).ownerChatId, chatId);
    sg.deleteChat(chatId, 'test');
    assert.equal(sg.get(`chatAccess/${chatId}`) ?? null, null);
  });

  it('remembers that a person wrote in it, in the page or through the tool, and nothing of an agent', async () => {
    let sg = getStateGraph();
    let proxy = {
      projectRoot: '/tmp',
      servers: new Map(),
      stateGraph: sg,
      broadcastMonitor() {},
    };
    let answer = async () => ({
      content: [],
      structuredContent: {
        taskId: '11111111-2222-4333-8444-777777777777',
      },
    });
    server.mcpProxy.requestFromChild = answer;
    proxy.requestFromChild = answer;
    let ways = {
      page: (chatId, caller) => server._handleChatSend(null, { chatId, prompt: 'Go on.' }, { caller }),
      tool: (chatId, caller) => resumeChatTool(proxy, { chatId, prompt: 'Go on.', workflow_bypass_reason: 'test' }, { caller }).catch(() => null),
    };
    for (let [way, write] of Object.entries(ways)) {
      let { id: chatId } = sg.createChat({ name: way, approval_mode: 'plan' }, 'test');
      let personAt = () => sg.get(`chatAccess/${chatId}`)?.personAt;
      await write(chatId, AGENT_CALLER);
      assert.equal(personAt(), undefined, way);
      await write(chatId, OWNER_CALLER);
      assert.ok(personAt() > 0, way);
    }
  });

  it('records the limits of the run that creates a chat, by the tool or by the route', async () => {
    let sg = getStateGraph();
    let proxy = {
      projectRoot: '/tmp',
      servers: new Map(),
      broadcastMonitor() {},
    };
    for (let [context, working] of [[worker, true], [{ caller: OWNER_CALLER }, false]]) {
      let result = await _routeToolCall(proxy, 'create_chat', { name: 'made' }, { context });
      let { chatId } = JSON.parse(result.content[0].text);
      assert.equal(isWorkingChat(sg, chatId, sg.getChat(chatId)), working);
      assert.equal(sg.get(`chatAccess/${chatId}`).working, working);
    }
  });

  it('gives an agent no way to move a chat under another parent over HTTP', async () => {
    let sg = getStateGraph();
    let routes = createProjectRoutes({
      stateGraph: sg,
    });
    let { secret } = getTaskSecretStore().mint({
      taskId: 'task-ws-agent',
      serverAssignedSlug: 'backend-engineer',
      scope: worker.verifiedScope,
    });
    async function post(route, body) {
      let req = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: route,
        socket: {
          remoteAddress: '127.0.0.1',
        },
        headers: {
          [TASK_SECRET_HEADER]: secret,
        },
      });
      process.nextTick(() => {
        req.emit('data', JSON.stringify(body));
        req.emit('end');
      });
      let answer = {};
      await routes[`POST ${route}`](req, {
        writeHead: (status) => {
          answer.status = status;
        },
        end: (text) => {
          answer.body = JSON.parse(text);
        },
      });
      return answer;
    }
    let { id: owned } = sg.createChat({ name: 'owned' }, 'test');
    let created = await post('/api/chats', { name: 'by agent' });
    assert.equal(sg.get(`chatAccess/${created.body.id}`).working, true);
    let moved = await post('/api/chats/update', { id: created.body.id, parentChatId: owned });
    assert.equal(moved.status, 403);
    assert.equal(sg.getChat(created.body.id).parentChatId ?? null, null);
  });
});
