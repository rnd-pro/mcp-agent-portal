import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

describe('state-sync patch application', () => {
  it('merges chat patches without dropping existing metadata', async () => {
    let { __stateSyncTest } = await import('../../web/state-sync.js?test=merge');

    __stateSyncTest.applySnapshot({
      v: 1,
      state: {
        chats: {
          chat1: {
            id: 'chat1',
            projectId: 'project1',
            parentChatId: null,
            name: 'Active Chat',
            pendingTaskId: null,
          },
        },
      },
    });

    __stateSyncTest.applyPatch({
      v: 2,
      ops: [
        {
          op: 'merge',
          path: 'chats/chat1',
          value: { pendingTaskId: 'task1', updatedAt: 123 },
        },
      ],
    });

    assert.deepEqual(__stateSyncTest.getState().chats.chat1, {
      id: 'chat1',
      projectId: 'project1',
      parentChatId: null,
      name: 'Active Chat',
      pendingTaskId: 'task1',
      updatedAt: 123,
    });
  });

  it('applies server delete patches', async () => {
    let { __stateSyncTest } = await import('../../web/state-sync.js?test=delete');

    __stateSyncTest.applySnapshot({
      v: 1,
      state: { chats: { chat1: { id: 'chat1' } } },
    });

    __stateSyncTest.applyPatch({
      v: 2,
      ops: [{ op: 'delete', path: 'chats/chat1' }],
    });

    assert.equal(__stateSyncTest.getState().chats.chat1, undefined);
  });
});

it('keeps the live board, replay and restarted publisher consistent through a projected chat event', async t => {
  let { createServer } = await import('node:http');
  let { once } = await import('node:events');
  let { WebSocket } = await import('ws');
  let { createStateSync } = await import('../../packages/symbiote-ui/core/state-sync.js');
  let { MCPProxyManager } = await import('../../src/node/proxy/mcp-proxy.js');
  let { getStateGraph } = await import('../../src/node/state-graph.js');
  let manager = new MCPProxyManager();
  manager.initStateSync();
  let graph = getStateGraph();
  let chatId = graph.createChat({ name: 'board' }, 'test').id;
  let card = { id: 'one', boardId: 'board', columnId: 'plan', entityRefs: { chatId } };
  graph.set('workflowCards/one', card, 'test');
  let server = createServer();
  let clients = [];
  server.on('upgrade', (request, socket, head) => manager.handleUpgrade(request, socket, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (let ws of clients) ws.terminate();
    server.close();
    await graph.flushChatWrites();
    graph.flush();
  });

  async function connect(mirror, cursor = '') {
    let ws = new WebSocket('ws://127.0.0.1:' + server.address().port + '/ws/state' + cursor);
    clients.push(ws);
    let frames = [];
    let pending;
    ws.on('message', data => {
      let message = JSON.parse(data.toString());
      frames.push({ method: message.method, result: mirror.ingest(message) });
      if (mirror.version === pending?.version) pending.resolve();
    });
    return {
      frames,
      async catchUp() {
        if (mirror.version !== graph.version) {
          await new Promise(resolve => { pending = { version: graph.version, resolve }; });
        }
        assert.ok(frames.every(frame => frame.result === 'applied'));
      },
    };
  }

  let live = createStateSync();
  let connected = await connect(live);
  await connected.catchUp();
  let replay = createStateSync();
  replay.ingest({ method: 'snapshot', params: { ...graph.getSnapshot(), epoch: live.epoch } });
  let cursor = '?since=' + replay.version + '&epoch=' + replay.epoch;
  graph.commit([
    { op: 'set', path: 'workflowCards/one', value: { ...card, columnId: 'execute' } },
    {
      op: 'set',
      path: 'workflowTransitions/tr',
      value: { id: 'tr', boardId: 'board', eventType: 'transition', cardId: 'one', fromColumnId: 'plan', toColumnId: 'execute', status: 'accepted', createdAt: 5000 },
    },
  ], 'test');
  let missed = await connect(replay, cursor);
  let fresh = createStateSync();
  let replacement = await connect(fresh, '?since=' + graph.version + '&epoch=previous-generation');
  await Promise.all([connected.catchUp(), missed.catchUp(), replacement.catchUp()]);
  assert.deepEqual(missed.frames.map(frame => frame.method), ['patch', 'patch']);
  assert.equal(replacement.frames[0].method, 'snapshot');
  assert.equal(graph.getChat(chatId).messages.filter(item => item.role === 'event').length, 1);
  for (let mirror of [live, replay, fresh]) {
    assert.equal(mirror.get('workflowCards/one').columnId, 'execute');
    assert.equal(mirror.get('workflowTransitions/tr').cardId, 'one');
    assert.deepEqual(mirror.get('chats/' + chatId), fresh.get('chats/' + chatId));
  }
});
