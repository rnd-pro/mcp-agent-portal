// The real AgentChat panel mounted under linkedom (workspace and sidebar stubbed): chat settings events on
// open and the panel's dashboard bus listeners across revisits and layout moves.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, Element, HTMLElement, customElements, Node } = parseHTML('<!doctype html><html><body></body></html>');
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
// Browsers keep every abort handler until its signal fires. Node 24 keeps only the last one per event target,
// so garbage collection could leave a removed panel's bus listeners attached.
globalThis.EventTarget = class extends EventTarget {
  addEventListener(type, listener, options) {
    let {
      signal,
      ...listenerOptions
    } = typeof options === 'object' && options ? options : {
      capture: Boolean(options),
    };
    if (signal?.aborted) return;
    super.addEventListener(type, listener, listenerOptions);
    signal?.addEventListener('abort', () => this.removeEventListener(type, listener, listenerOptions), {
      once: true,
    });
  }
};
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};
document.adoptedStyleSheets = [];
for (let tag of [
  'chat-sidebar',
  'chat-workspace',
]) {
  customElements.define(tag, class extends HTMLElement {});
}

const { AgentChat } = await import('../../web/panels/AgentChat/AgentChat.js');
const { emit, state: dashState } = await import('../../web/dashboard-state.js');
const { chatSettingsEvent } = await import('../../src/node/chat-events/config-events.js');

const DESTRUCTION_WAIT_MS = 150;

const ADAPTER_METADATA = {
  pool: {
    parameters: [
      {
        id: 'agent',
        type: 'select',
        options: [
          {
            val: 'orchestrator',
            text: 'Orchestrator',
            resourceGroup: null,
          },
        ],
      },
      {
        id: 'resource_group',
        type: 'select',
        options: [
          {
            val: 'none',
            text: 'Manual',
          },
          {
            val: 'standard',
            text: 'standard',
          },
        ],
      },
      {
        id: 'approval_mode',
        type: 'select',
        options: [
          {
            val: 'yolo',
          },
          {
            val: 'plan',
          },
        ],
      },
    ],
  },
  claude: {
    parameters: [
      {
        id: 'model',
        type: 'select',
        options: [
          'model-a',
          'model-b',
        ],
        preferred: [],
      },
    ],
  },
  _resourceGroupDefaults: {
    byProvider: {},
  },
};

let wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A Portal API stub: chats as the server stores them, settings events as the server would record them
 * (chatSettingsEvent of POST /api/chats/update), and adapter metadata the test can hold back.
 */
function createPortalServer() {
  let chats = {
    plain: {
      id: 'plain',
      name: 'Plain chat',
    },
  };
  let requests = [];
  let settingsEvents = [];
  let releaseMetadata;
  let metadataReady = new Promise((resolve) => {
    releaseMetadata = resolve;
  });
  let answers = {
    '/api/adapter/types': async () => {
      await metadataReady;
      return {
        metadata: ADAPTER_METADATA,
      };
    },
    '/api/chats/get': async (body) => ({
      ...chats[body.id],
    }),
    '/api/chats/messages/page': async () => ({
      messages: [],
      start: 0,
      end: 0,
      total: 0,
    }),
    '/api/chats/update': async ({ id, ...updates }) => {
      let event = chatSettingsEvent(chats[id], updates, {
        chatId: id,
      });
      if (event) settingsEvents.push(event);
      chats[id] = {
        ...chats[id],
        ...updates,
      };
      return {
        ok: true,
      };
    },
  };
  let fetch = async (url, init = {}) => {
    let body = JSON.parse(init.body || '{}');
    requests.push({
      url,
      body,
    });
    let data = await (answers[url]?.(body) ?? {});
    return {
      ok: true,
      status: 200,
      json: async () => data,
    };
  };
  return {
    fetch,
    requests,
    settingsEvents,
    releaseMetadata,
  };
}

function mountPanel() {
  let panel = /** @type {AgentChat} */ (document.createElement('pg-agent-chat'));
  document.body.appendChild(panel);
  return panel;
}

async function openChat(chatId) {
  dashState.activeChatId = chatId;
  emit('active-chat-changed', {
    id: chatId,
  });
  await wait(10);
}

let server;
let originalFetch = globalThis.fetch;
let originalConsoleError = console.error;

beforeEach(() => {
  server = createPortalServer();
  globalThis.fetch = server.fetch;
  console.error = () => {};
  dashState.activeChatId = null;
});

afterEach(async () => {
  document.body.replaceChildren();
  await wait(DESTRUCTION_WAIT_MS);
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
});

describe('AgentChat model settings events', () => {
  for (let metadataFirst of [true, false]) {
    let order = metadataFirst ? 'before' : 'after';
    it(`records no settings change when a chat opens with adapter metadata arriving ${order} it`, async () => {
      let panel = mountPanel();
      if (metadataFirst) server.releaseMetadata();
      await wait(10);
      await openChat('plain');
      server.releaseMetadata();
      await wait(10);

      assert.equal(panel.$.chatParams.provider, 'claude');
      assert.equal(panel.$.chatParams.model, 'model-a');
      assert.deepEqual(server.settingsEvents, []);
      assert.deepEqual(server.requests.filter((request) => request.url === '/api/chats/update'), []);
    });
  }

  it('still saves and records a model the user picks', async () => {
    let panel = mountPanel();
    server.releaseMetadata();
    await wait(10);
    await openChat('plain');

    panel._handleWorkspaceFooterIntent({
      id: 'model',
      value: 'model-b',
    });
    await wait(10);

    let modelEvents = server.settingsEvents.filter((event) => event.details.model === 'model-b');
    assert.equal(modelEvents.length, 1);
    assert.equal(modelEvents[0].type, 'model_selected');
    assert.equal(modelEvents[0].source, 'owner');
  });
});

describe('AgentChat sent message', () => {
  let link = name => `https://docs.google.com/document/d/${name}-document-00000001/edit`;

  it('names what the owner typed apart from the goal, the attached context and a queued message', async () => {
    let panel = mountPanel();
    server.releaseMetadata();
    await wait(10);
    await openChat('plain');
    let sent = [];
    let socket = Object.assign(new EventTarget(), {
      readyState: WebSocket.OPEN,
      send: data => sent.push(JSON.parse(data)),
      close() {},
    });
    panel._wsClient._ensureChatWs = () => socket;
    panel.$.chatAdapter = 'pool';
    panel.$.activeGoal = {
      id: 'goal-1',
      title: `Summarize ${link('title')}`,
      description: `Card text ${link('body')}`,
      status: 'active',
      queue: [{
        id: 'queued-1',
        text: `Then ${link('queued')}`,
        status: 'queued',
        delivery: 'after',
      }],
    };
    panel._isGoalIntentActive = () => true;
    let done = async () => {
      socket.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({
          method: 'chat.error',
          params: {
            chatId: 'plain',
          },
        }),
      }));
      await wait(10);
    };

    panel._syncComposerParamsFromDom = () => null;
    panel.$.inputVal = `Read ${link('typed')}`;
    panel._sendMessage();
    await wait(10);
    assert.equal(sent.length, 1);
    let { prompt, ownerText } = sent[0].params;
    for (let name of ['title', 'body', 'typed']) assert.ok(prompt.includes(link(name)), name);
    assert.equal(ownerText, `Read ${link('typed')}`);
    await done();

    panel._dispatchNextQueuedGoalMessage();
    await wait(10);
    assert.equal(sent.length, 2);
    assert.ok(sent[1].params.prompt.includes(link('queued')));
    assert.equal(sent[1].params.ownerText, undefined);
    await done();
  });
});

describe('AgentChat dashboard bus listeners', () => {
  it('keeps unsent text and files with their chat and drops only the deleted draft', async () => {
    let panel = mountPanel();
    server.releaseMetadata();
    await openChat('plain');
    panel.$.inputVal = 'Agent Portal history';
    panel.$.attachedContext = [{ type: 'file', path: 'web/services/chat-run.js' }];
    await openChat('other');
    assert.equal(panel.$.inputVal, '');
    assert.deepEqual(panel.$.attachedContext, []);
    panel.$.inputVal = 'Agent Portal board';
    await openChat('plain');
    assert.equal(panel.$.inputVal, 'Agent Portal history');
    assert.equal(panel.$.attachedContext[0]?.path, 'web/services/chat-run.js');
    emit('chat-deleted', { id: 'other' });
    await openChat('plain');
    assert.equal(panel.$.inputVal, 'Agent Portal history');
    await openChat('other');
    assert.equal(panel.$.inputVal, '');
    emit('chat-deleted', { id: 'plain' });
    await openChat('plain');
    assert.equal(panel.$.inputVal, '');
    assert.deepEqual(panel.$.attachedContext, []);
  });

  /** Count the panel handlers each bus event reaches, per panel. */
  function spyBusHandlers() {
    let calls = [];
    let originals = {};
    for (let method of [
      '_loadChat',
      '_handleExternalChatUpdate',
      '_attachContext',
    ]) {
      originals[method] = AgentChat.prototype[method];
      AgentChat.prototype[method] = function (...args) {
        calls.push({
          method,
          panel: this,
        });
        return originals[method].apply(this, args);
      };
    }
    return {
      calls,
      restore() {
        Object.assign(AgentChat.prototype, originals);
      },
    };
  }

  async function emitBusEvents() {
    await openChat('plain');
    emit('chat-updated', {
      id: 'plain',
    });
    emit('graph-context-selected', {
      type: 'file',
      path: 'src/fixture.js',
    });
    await wait(10);
  }

  it('reaches only the mounted panel after earlier panels were removed', async () => {
    server.releaseMetadata();
    for (let visit = 0; visit < 3; visit += 1) {
      let removed = mountPanel();
      await wait(10);
      removed.remove();
      await wait(DESTRUCTION_WAIT_MS);
    }
    let panel = mountPanel();
    await wait(10);
    let spy = spyBusHandlers();
    try {
      await emitBusEvents();
    } finally {
      spy.restore();
    }

    assert.deepEqual(spy.calls.map((call) => call.method), [
      '_loadChat',
      '_handleExternalChatUpdate',
      '_attachContext',
    ]);
    assert.ok(spy.calls.every((call) => call.panel === panel));
  });

  it('keeps the panel on the bus through a layout move', async () => {
    server.releaseMetadata();
    let panel = mountPanel();
    await wait(10);
    let host = document.createElement('div');
    document.body.appendChild(host);
    host.appendChild(panel);
    await wait(DESTRUCTION_WAIT_MS);

    let spy = spyBusHandlers();
    try {
      await emitBusEvents();
    } finally {
      spy.restore();
    }

    assert.deepEqual(spy.calls.filter((call) => call.panel === panel).map((call) => call.method), [
      '_loadChat',
      '_handleExternalChatUpdate',
      '_attachContext',
    ]);
    assert.equal(panel._loadedChatId, 'plain');
    assert.equal(panel.$.chatName, 'Plain chat');
    assert.deepEqual(panel.$.attachedContext.map((item) => item.path), [
      'src/fixture.js',
    ]);
  });
});
