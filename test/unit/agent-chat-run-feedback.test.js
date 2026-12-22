// Chat run feedback (P5, P10): failed runs and lost connections end the stop mode with a visible notice, the stop
// button sends one cancel, a double Enter creates one chat, the chat socket reports its connection state, and the
// delegation status poll shows loading and failure.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, Element, HTMLElement, customElements, Node, Event: DomEvent } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  Element,
  HTMLElement,
  customElements,
  Node,
  location: new URL('http://127.0.0.1/#dashboard'),
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
  cancelAnimationFrame: (handle) => clearTimeout(handle),
});
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};
document.adoptedStyleSheets = [];

customElements.define('chat-sidebar', class extends HTMLElement {});
customElements.define('chat-workspace', class extends HTMLElement {
  loadStates = [];

  getComposer() {
    if (!this._composer) {
      let composer = document.createElement('div');
      Object.assign(composer, {
        labels: null,
        sending: false,
        setSendLabels(labels) {
          this.labels = labels;
        },
        setSending(active) {
          this.sending = active;
        },
      });
      this._composer = composer;
    }
    return this._composer;
  }

  getTranscript() {
    if (!this._transcript) {
      this._transcript = document.createElement('div');
      this._transcript.renderLiveStatus = () => {};
    }
    return this._transcript;
  }

  setLoadState(load) {
    this.loadStates.push(load);
  }
});

class FakeSocket extends EventTarget {
  static OPEN = 1;
  static opened = [];
  readyState = FakeSocket.OPEN;
  sent = [];

  constructor() {
    super();
    FakeSocket.opened.push(this);
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
    this.onclose?.();
  }

  receive(method, params) {
    this.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        method,
        params,
      }),
    }));
  }
}
globalThis.WebSocket = FakeSocket;
window.SpeechRecognition = class {
  start() {}

  abort() {}

  stop() {}
};

const { AgentChat } = await import('../../web/panels/AgentChat/AgentChat.js');
const { ChatWsClient } = await import('../../web/services/chat-ws-client.js');
const { createDelegationPoller } = await import('../../web/panels/AgentChat/delegation-poller.js');
const { tPortal } = await import('../../web/common/localization.js');

let wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

let requests;
let handlers;
let originalFetch = globalThis.fetch;
let originalConsoleError = console.error;

function respond(status, body) {
  return {
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

beforeEach(() => {
  requests = [];
  handlers = {};
  FakeSocket.opened = [];
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url, method: init.method || 'GET' });
    if (handlers[url]) return handlers[url](init);
    return respond(200, {});
  };
  console.error = () => {};
});

afterEach(async () => {
  document.body.replaceChildren();
  await wait(50);
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
});

async function mountPanel() {
  let panel = /** @type {any} */ (document.createElement('pg-agent-chat'));
  document.body.appendChild(panel);
  await wait(10);
  panel.$.isInputDisabled = false;
  return panel;
}

let posts = (url) => requests.filter((request) => request.url === url && request.method === 'POST').length;
let lastLoadState = (panel) => panel._getWorkspace().loadStates.at(-1);

describe('AgentChat run feedback', () => {
  it('names the send button from the Portal locale', async () => {
    let panel = await mountPanel();
    assert.deepEqual(panel._getComposer().labels, {
      send: tPortal('chat.send'),
      stop: tPortal('chat.stop'),
    });
  });

  it('creates one chat for two quick submits of a new chat', async () => {
    let release;
    handlers['/api/chats'] = () => new Promise((resolve) => {
      release = () => resolve(respond(200, { ok: true, id: 'chat-new' }));
    });
    let panel = await mountPanel();
    panel.$.inputVal = 'first message';
    let first = panel._sendMessage();
    let second = panel._sendMessage();
    await wait(10);
    release();
    await second;
    await wait(20);
    assert.equal(posts('/api/chats'), 1);
    void first;
  });

  it('shows a failed chat creation instead of failing silently', async () => {
    handlers['/api/chats'] = () => respond(500, { error: 'disk full' });
    let panel = await mountPanel();
    panel.$.inputVal = 'message';
    await panel._sendMessage();
    let load = lastLoadState(panel);
    assert.equal(load.failedText, tPortal('chat.createFailed'));
    assert.equal(load.errorText, 'disk full');
  });

  it('takes the speech baseline before showing a transcribed prompt and never repeats the last answer', async () => {
    let panel = await mountPanel();
    panel._loadedChatId = 'voice';
    panel._chatRequests.open('voice', 'global');
    panel.$.messages = [{ role: 'agent', text: 'Previous answer' }];
    panel.$.inputVal = 'Transcribed prompt';
    let spoken = [];
    let baseline;
    let append = panel._appendVisibleMessages.bind(panel);
    panel._appendVisibleMessages = (...args) => {
      baseline = panel._voiceResponseLastAgentKey;
      append(...args);
    };
    panel._wakeModeEnabled = true;
    panel._voiceResponseEnabled = true;
    panel._speakAgentResponseText = text => spoken.push(text);
    panel._wsClient.send = async () => '';
    await panel._sendMessage({ voiceTranscribed: true });
    assert.equal(baseline, '0:Previous answer');
    assert.deepEqual(panel.$.messages.at(-1), { role: 'user', text: 'Transcribed prompt' });
    assert.equal(posts('/api/chats/message'), 1);
    assert.deepEqual(spoken, []);
  });

  it('sends one cancel for repeated stop presses', async () => {
    let panel = await mountPanel();
    panel._loadedChatId = 'chat-1';
    panel._activeTaskId = 'task-1';
    panel._setSending(true);
    let workspace = panel._getWorkspace();
    workspace.dispatchEvent(new DomEvent('chat-workspace-stop'));
    workspace.dispatchEvent(new DomEvent('chat-workspace-stop'));
    await wait(10);
    let cancels = FakeSocket.opened.flatMap((socket) => socket.sent).filter((message) => message.method === 'chat.cancel');
    assert.equal(cancels.length, 1);
  });

  it('ends the stop mode on chat.error and shows the server text above the transcript', async () => {
    let panel = await mountPanel();
    panel._loadedChatId = 'chat-1';
    panel._chatRequests.open('chat-1', 'global');
    let sent = panel._wsClient.send('chat-1', 'prompt', {}, null);
    panel._setSending(true);
    FakeSocket.opened.at(-1).receive('chat.error', { chatId: 'chat-1', error: 'delegate refused' });
    await sent;
    assert.equal(panel._isSending, false);
    let load = lastLoadState(panel);
    assert.equal(load.state, 'ready');
    assert.equal(load.failedText, tPortal('chat.runFailed'));
    assert.equal(load.errorText, 'delegate refused');
  });

  it('ends the stop mode when the socket closes during a resume and offers Retry', async () => {
    let panel = await mountPanel();
    panel._loadedChatId = 'chat-1';
    panel._chatRequests.open('chat-1', 'global');
    panel._setSending(true);
    panel._wsClient.resume('chat-1', 'task-1');
    FakeSocket.opened.at(-1).close();
    await wait(10);
    assert.equal(panel._isSending, false);
    let load = lastLoadState(panel);
    assert.equal(load.failedText, tPortal('chat.connectionLost'));
    assert.equal(load.retryText, tPortal('text.retry'));
  });
});

describe('AgentChat session id adoption', () => {
  let sessionPosts = () => requests.filter((request) => request.url === '/api/chats/session').length;

  it('adopts a session id the server accepts', async () => {
    handlers['/api/chats/session'] = () => respond(200, { ok: true });
    let panel = await mountPanel();
    panel._loadedChatId = 'chat-1';
    panel._sessionId = 'old-session-0001';
    await panel._wsClient.opts.onSessionId('new-session-0001');
    assert.equal(panel._sessionId, 'new-session-0001');
    assert.equal(sessionPosts(), 1);
  });

  it('keeps the previous session and shows the reason when the server refuses the id', async () => {
    handlers['/api/chats/session'] = () => respond(400, { error: 'malformed session id' });
    let panel = await mountPanel();
    panel._loadedChatId = 'chat-1';
    panel._sessionId = 'old-session-0001';
    await panel._wsClient.opts.onSessionId('bad id');
    assert.equal(panel._sessionId, 'old-session-0001');
    let load = lastLoadState(panel);
    assert.equal(load.failedText, tPortal('chat.sessionSaveFailed'));
    assert.equal(load.errorText, 'malformed session id');
  });

  it('keeps the previous session and shows the reason when the request fails on the network', async () => {
    handlers['/api/chats/session'] = () => {
      throw new TypeError('fetch failed');
    };
    let panel = await mountPanel();
    panel._loadedChatId = 'chat-1';
    panel._sessionId = 'old-session-0001';
    await panel._wsClient.opts.onSessionId('new-session-0001');
    assert.equal(panel._sessionId, 'old-session-0001');
    let load = lastLoadState(panel);
    assert.equal(load.failedText, tPortal('chat.sessionSaveFailed'));
    assert.equal(load.errorText, 'fetch failed');
  });

  it('does not adopt a session id saved for a chat the panel has left', async () => {
    let release;
    handlers['/api/chats/session'] = () => new Promise((resolve) => {
      release = () => resolve(respond(200, { ok: true }));
    });
    let panel = await mountPanel();
    panel._loadedChatId = 'chat-1';
    panel._sessionId = 'old-session-0001';
    let adoption = panel._wsClient.opts.onSessionId('new-session-0001');
    await wait(10);
    panel._loadedChatId = 'chat-2';
    release();
    await adoption;
    assert.equal(panel._sessionId, 'old-session-0001');
  });
});

describe('chat socket connection state', () => {
  it('reports connecting, open and closed', () => {
    let statuses = [];
    let client = new ChatWsClient({
      onStatus: (status) => statuses.push(status),
    });
    assert.equal(client.status, 'idle');
    let socket = client._ensureChatWs();
    socket.onopen();
    socket.close();
    assert.deepEqual(statuses, ['connecting', 'open', 'closed']);
    assert.equal(client.status, 'closed');
  });
});

describe('delegation status poll', () => {
  it('is busy until the first answer, reports a failure once, recovers, and marks a missing task lost', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    let answers = [];
    let calls = 0;
    let events = [];
    let poller = createDelegationPoller({
      fetchTasks: async () => {
        calls += 1;
        let next = answers.shift();
        if (next instanceof Error) throw next;
        return next;
      },
      onTasks: (tasks) => events.push(['tasks', tasks]),
      onFinished: () => events.push(['finished']),
      onBusy: (busy) => events.push(['busy', busy]),
      onFailure: (error) => events.push(['failure', error.message]),
      onRecovered: () => events.push(['recovered']),
      intervalMs: 100,
      maxMissing: 2,
    });
    let tick = async () => {
      t.mock.timers.tick(100);
      await wait(0);
    };

    answers.push(new Error('poll failed'), new Error('poll failed again'), { a: { status: 'running' } }, {}, {});
    poller.start(['a']);
    assert.deepEqual(events.shift(), ['busy', true]);
    await tick();
    await tick();
    assert.deepEqual(events.splice(0), [['failure', 'poll failed']], 'one failure per streak');
    await tick();
    assert.deepEqual(events.splice(0), [['busy', false], ['recovered'], ['tasks', { a: { status: 'running' } }]]);
    await tick();
    assert.deepEqual(events.splice(0), [['tasks', {}]]);
    await tick();
    assert.deepEqual(events.splice(0), [['tasks', { a: { status: 'lost' } }], ['finished']]);
    assert.equal(poller.running, false);
    assert.equal(calls, 5);
  });

  it('runs one poll at a time and drops the answer of a stopped poll', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    let release;
    let calls = 0;
    let shown = [];
    let poller = createDelegationPoller({
      fetchTasks: () => {
        calls += 1;
        return new Promise((resolve) => {
          release = () => resolve({ a: { status: 'done' } });
        });
      },
      onTasks: (tasks) => shown.push(tasks),
      intervalMs: 100,
    });
    poller.start(['a']);
    t.mock.timers.tick(100);
    t.mock.timers.tick(100);
    t.mock.timers.tick(100);
    assert.equal(calls, 1, 'a slow poll is not overtaken');
    poller.stop();
    release();
    await wait(0);
    assert.deepEqual(shown, []);
  });
});
