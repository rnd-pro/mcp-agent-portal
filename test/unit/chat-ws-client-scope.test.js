import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

class FakeSocket extends EventTarget {
  static OPEN = 1;
  readyState = FakeSocket.OPEN;
  sent = [];

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {}

  receive(method, params) {
    this.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        method,
        params,
      }),
    }));
  }
}

globalThis.location ??= new URL('http://127.0.0.1/');
globalThis.WebSocket = FakeSocket;

const { ChatWsClient } = await import('../../web/services/chat-ws-client.js');

/** A client whose view shows `view.openChat`; every view callback and pull is recorded. */
function createClient() {
  let view = {
    openChat: 'one',
    calls: [],
    pulls: [],
    messages: [],
  };
  let record = (name) => (...args) => view.calls.push({
    name,
    args,
  });
  let client = new ChatWsClient({
    isOpenChat: (chatId) => chatId === view.openChat,
    getMessages: () => view.messages,
    setMessages: (messages) => {
      view.messages = messages;
    },
    onBackgroundToggle: record('onBackgroundToggle'),
    onMeta: record('onMeta'),
    onTaskStarted: record('onTaskStarted'),
    onProjectTransaction: record('onProjectTransaction'),
    onDone: record('onDone'),
    onError: record('onError'),
    pullMessages: async (chatId, detail) => {
      view.pulls.push({
        chatId,
        final: detail.final === true,
      });
    },
  });
  let socket = client._ensureChatWs();
  return {
    client,
    view,
    socket,
  };
}

let callNames = (view) => view.calls.map((call) => call.name);

describe('chat socket callbacks follow the open chat', () => {
  beforeEach((context) => {
    context.mock.timers.enable({
      apis: [
        'setTimeout',
        'setInterval',
      ],
    });
  });

  afterEach((context) => {
    context.mock.timers.reset();
  });

  it('applies the events of the open chat', async (context) => {
    let { client, view, socket } = createClient();
    let sent = client.send('one', 'prompt', {}, null);
    socket.receive('chat.delegated', {
      chatId: 'one',
      taskId: 'task-one',
    });
    socket.receive('chat.meta', {
      chatId: 'one',
      taskId: 'task-one',
      phase: 'tool',
      messageCount: 2,
    });
    socket.receive('chat.done', {
      chatId: 'one',
      taskId: 'task-one',
    });
    context.mock.timers.tick(500);
    await sent;

    assert.deepEqual(callNames(view), [
      'onMeta',
      'onTaskStarted',
      'onMeta',
      'onBackgroundToggle',
      'onMeta',
      'onDone',
    ]);
  });

  it('keeps the events of a chat the user left out of the open chat', async (context) => {
    let { client, view, socket } = createClient();
    let sent = client.send('one', 'prompt', {}, null);
    socket.receive('chat.delegated', {
      chatId: 'one',
      taskId: 'task-one',
    });
    view.calls = [];
    view.openChat = 'two';

    socket.receive('chat.meta', {
      chatId: 'one',
      taskId: 'task-one',
      phase: 'tool',
      messageCount: 2,
    });
    socket.receive('chat.projectTransaction', {
      chatId: 'one',
      taskId: 'task-one',
      projectId: null,
      transaction: {
        id: 'tx-1',
      },
    });
    socket.receive('chat.done', {
      chatId: 'one',
      taskId: 'task-one',
    });
    context.mock.timers.tick(500);
    await sent;

    assert.deepEqual(view.calls, []);
    assert.deepEqual(view.pulls.at(-1), {
      chatId: 'one',
      final: true,
    });
  });

  it('adds no connection-lost note to another chat', async () => {
    let { client, view, socket } = createClient();
    let sent = client.send('one', 'prompt', {}, null);
    view.openChat = 'two';
    view.messages = [
      {
        role: 'user',
        text: 'Hello from chat two',
      },
    ];

    socket.dispatchEvent(new Event('close'));
    let outcome = await sent.then(() => null, (error) => error);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(outcome?.reason, 'connection');
    assert.deepEqual(view.messages.map((message) => message.text), ['Hello from chat two']);
  });

  it('keeps pulling chat two when the run of chat one ends', async (context) => {
    let { client, view, socket } = createClient();
    let sentOne = client.send('one', 'prompt', {}, null);
    socket.receive('chat.delegated', {
      chatId: 'one',
      taskId: 'task-one',
    });
    client.send('two', 'prompt', {}, null);
    socket.receive('chat.delegated', {
      chatId: 'two',
      taskId: 'task-two',
    });
    socket.receive('chat.done', {
      chatId: 'one',
      taskId: 'task-one',
    });
    context.mock.timers.tick(500);
    await sentOne;
    view.pulls = [];

    context.mock.timers.tick(2000);
    assert.deepEqual(view.pulls, []);
    context.mock.timers.tick(28000);

    assert.deepEqual(view.pulls, [
      {
        chatId: 'two',
        final: false,
      },
    ]);
  });

  it('does not follow a chat twice after A, B, A during a run', async (context) => {
    let { client, view, socket } = createClient();
    let sent = client.send('one', 'prompt', {}, null);
    socket.receive('chat.delegated', {
      chatId: 'one',
      taskId: 'task-one',
    });
    view.openChat = 'two';
    view.openChat = 'one';

    client.resume('one', 'task-one');
    assert.equal(socket.sent.filter((message) => message.method === 'chat.resume').length, 0);

    view.calls = [];
    socket.receive('chat.done', {
      chatId: 'one',
      taskId: 'task-one',
    });
    context.mock.timers.tick(500);
    await sent;

    assert.equal(callNames(view).filter((name) => name === 'onDone').length, 1);
  });

  it('dispose ends a pending send without view updates, pulls or a later listener', async (context) => {
    let { client, view, socket } = createClient();
    let sent = client.send('one', 'prompt', {}, null);
    socket.receive('chat.delegated', {
      chatId: 'one',
      taskId: 'task-one',
    });
    view.calls = [];

    client.dispose();
    assert.equal(await sent, '');
    socket.receive('chat.done', {
      chatId: 'one',
      taskId: 'task-one',
    });
    context.mock.timers.tick(5000);

    assert.deepEqual(view.calls, []);
    assert.deepEqual(view.pulls, []);
    assert.equal(client._followedChats.size, 0);
  });

  it('resumes a chat that no listener follows', () => {
    let { client, socket } = createClient();
    client.resume('one', 'task-one');

    assert.deepEqual(socket.sent, [
      {
        method: 'chat.resume',
        params: {
          chatId: 'one',
          taskId: 'task-one',
        },
      },
    ]);
  });
});
