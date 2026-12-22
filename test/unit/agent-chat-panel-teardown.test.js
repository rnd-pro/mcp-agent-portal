// The real AgentChat panel under linkedom with a stub chat workspace: work it starts for the panel (composer
// overlay sync, delegation status polling) across a layout move and after the panel is destroyed.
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
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};
document.adoptedStyleSheets = [];

customElements.define('chat-sidebar', class extends HTMLElement {});
customElements.define('chat-workspace', class extends HTMLElement {
  getComposer() {
    this._composer ??= document.createElement('div');
    return this._composer;
  }

  getTranscript() {
    this._transcript ??= document.createElement('div');
    return this._transcript;
  }
});

class FakeSocket extends EventTarget {
  static OPEN = 1;
  static opened = [];
  readyState = FakeSocket.OPEN;

  constructor() {
    super();
    FakeSocket.opened.push(this);
  }

  send() {}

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

class FakeSpeechRecognition {
  static active = new Set();

  start() {
    FakeSpeechRecognition.active.add(this);
  }

  abort() {
    FakeSpeechRecognition.active.delete(this);
  }

  stop() {
    FakeSpeechRecognition.active.delete(this);
  }
}
window.SpeechRecognition = FakeSpeechRecognition;

const { AgentChat } = await import('../../web/panels/AgentChat/AgentChat.js');
const { events: dashEvents } = await import('../../web/dashboard-state.js');

const DESTRUCTION_WAIT_MS = 150;
const DELEGATION_POLL_MS = 3000;
const LIVE_PULL_MS = 2000;

let wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function mountPanel() {
  let panel = /** @type {AgentChat} */ (document.createElement('pg-agent-chat'));
  document.body.appendChild(panel);
  return panel;
}

/** Counts the window listeners that are attached, by event type. */
function trackWindowListeners() {
  let active = new Map();
  let add = globalThis.addEventListener;
  let remove = globalThis.removeEventListener;
  globalThis.addEventListener = (type, listener, options) => {
    if (!active.has(type)) active.set(type, new Set());
    active.get(type).add(listener);
    return add?.call(globalThis, type, listener, options);
  };
  globalThis.removeEventListener = (type, listener, options) => {
    active.get(type)?.delete(listener);
    return remove?.call(globalThis, type, listener, options);
  };
  return {
    count: (type) => active.get(type)?.size || 0,
    restore() {
      globalThis.addEventListener = add;
      globalThis.removeEventListener = remove;
    },
  };
}

let requests;
let originalFetch = globalThis.fetch;
let originalConsoleError = console.error;

beforeEach(() => {
  requests = [];
  globalThis.fetch = async (url) => {
    requests.push(url);
    let data = url === '/api/state/tasks'
      ? {
        tasks: {
          'task-1': {
            status: 'running',
          },
        },
      }
      : {};
    return {
      ok: true,
      status: 200,
      json: async () => data,
    };
  };
  console.error = () => {};
});

afterEach(async () => {
  document.body.replaceChildren();
  await wait(DESTRUCTION_WAIT_MS);
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
});

describe('AgentChat panel teardown', () => {
  it('keeps the composer overlay synced to window resizes after a layout move', async () => {
    let listeners = trackWindowListeners();
    try {
      let panel = mountPanel();
      await wait(10);
      assert.equal(listeners.count('resize'), 1, 'bound after the first render');

      let host = document.createElement('div');
      document.body.appendChild(host);
      host.appendChild(panel);
      await wait(DESTRUCTION_WAIT_MS);
      assert.equal(listeners.count('resize'), 1, 'bound again after a layout move');

      panel.remove();
      await wait(DESTRUCTION_WAIT_MS);
      assert.equal(listeners.count('resize'), 0, 'released when the panel is removed');
    } finally {
      listeners.restore();
    }
  });

  it('stops polling delegation statuses when the panel is destroyed', { timeout: 20000 }, async () => {
    let panel = mountPanel();
    await wait(10);
    panel._startDelegationPolling(['task-1'], document.createElement('div'));

    panel.remove();
    await wait(DESTRUCTION_WAIT_MS);
    let before = requests.filter((url) => url === '/api/state/tasks').length;
    await wait(DELEGATION_POLL_MS + 500);
    let after = requests.filter((url) => url === '/api/state/tasks').length;

    assert.equal(after - before, 0, 'no status request after destroy');
  });
});

describe('AgentChat voice and live updates', () => {
  it('keeps wake listening across a layout move and stops it when the panel is destroyed', async () => {
    let panel = mountPanel();
    await wait(10);
    await panel._toggleWakeMode();
    assert.equal(FakeSpeechRecognition.active.size, 1, 'wake recognition runs');

    let host = document.createElement('div');
    document.body.appendChild(host);
    host.appendChild(panel);
    await wait(DESTRUCTION_WAIT_MS);
    assert.equal(panel._wakeModeEnabled, true, 'wake mode stays on after a layout move');
    assert.equal(FakeSpeechRecognition.active.size, 1, 'wake recognition still runs after a layout move');

    panel.remove();
    await wait(DESTRUCTION_WAIT_MS);
    assert.equal(FakeSpeechRecognition.active.size, 0, 'wake recognition stops on destroy');
  });

  it('closes the chat socket and stops live pulls when the panel is destroyed', { timeout: 20000 }, async () => {
    let panel = mountPanel();
    await wait(10);
    FakeSocket.opened = [];
    panel._wsClient.resume('chat-1', 'task-1');
    let [socket] = FakeSocket.opened;
    socket.receive('chat.resumed', {
      chatId: 'chat-1',
      taskId: 'task-1',
    });

    panel.remove();
    await wait(DESTRUCTION_WAIT_MS);
    let liveUpdates = 0;
    let countLiveUpdate = () => {
      liveUpdates++;
    };
    dashEvents.addEventListener('chat-live-updated', countLiveUpdate);
    try {
      await wait(LIVE_PULL_MS + 500);
    } finally {
      dashEvents.removeEventListener('chat-live-updated', countLiveUpdate);
    }

    assert.equal(liveUpdates, 0, 'no live pull after destroy');
    assert.equal(socket.readyState, 3, 'chat socket closed on destroy');
  });
});

describe('AgentChat class flags', () => {
  it('does not declare the unused static isoMode flag', () => {
    assert.equal(Object.hasOwn(AgentChat, 'isoMode'), false);
  });
});
