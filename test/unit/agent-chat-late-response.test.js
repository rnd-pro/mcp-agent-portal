import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, HTMLElement, customElements, Node } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  HTMLElement,
  customElements,
  Node,
  location: new URL('http://127.0.0.1/#dashboard'),
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
});
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};

const { AgentChat } = await import('../../web/panels/AgentChat/AgentChat.js');

/**
 * A chat server whose answers the test releases one by one.
 * `honorAbort: false` answers aborted requests anyway, like a response already on its way.
 */
function createChatServer({ honorAbort = true } = {}) {
  let requests = [];
  let fetch = (url, init = {}) => new Promise((resolve, reject) => {
    let body = JSON.parse(init.body || '{}');
    let request = {
      url,
      body,
      chatId: body.chatId || body.id,
      kind: url.endsWith('/messages/page') ? (body.before === undefined ? 'page' : 'older') : 'meta',
      signal: init.signal,
      taken: false,
      answer(data) {
        resolve({
          ok: true,
          status: 200,
          json: async () => data,
        });
      },
    };
    if (honorAbort) {
      init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    }
    requests.push(request);
  });
  return {
    fetch,
    requests,
    async next(kind, chatId) {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        let request = requests.find((item) => !item.taken && item.kind === kind && item.chatId === chatId);
        if (request) {
          request.taken = true;
          return request;
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      throw new Error(`No ${kind} request for ${chatId}`);
    },
  };
}

function meta(chatId) {
  return {
    id: chatId,
    name: `Chat ${chatId}`,
    adapter: 'pool',
  };
}

function page(chatId, text, { start = 0, total = 1 } = {}) {
  return {
    messages: [
      {
        role: 'user',
        text,
      },
    ],
    start,
    end: start + 1,
    total,
    hasBefore: start > 0,
  };
}

/** The panel's chat logic without its rendering: Symbiote state is a plain object here. */
function createPanel() {
  let panel = new AgentChat();
  Object.defineProperty(panel, '$', {
    value: {
      messages: [],
      messageItems: [],
      messageWindow: null,
      chatParams: {},
      chatName: '',
    },
  });
  Object.assign(panel, {
    _audioRecorder: {
      cancel() {},
    },
    _wsClient: {
      resume() {},
    },
    _removeVoicePreview() {},
    _syncVoiceControls() {},
    _setSending() {},
    _updateComposerFooter() {},
    _updateEmptyState() {},
    _focusInput() {},
    _renderMessages() {},
    _getWorkspace() {
      return null;
    },
    _getTranscript() {
      return null;
    },
  });
  return panel;
}

let texts = (panel) => panel.$.messages.map((message) => message.text);
let originalFetch = globalThis.fetch;
let originalConsoleError = console.error;

beforeEach(() => {
  console.error = () => {};
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
});

describe('AgentChat late responses (scenario S15)', () => {
  for (let honorAbort of [true, false]) {
    let mode = honorAbort ? 'aborted' : 'answered despite the abort';
    it(`keeps chat two when the history of chat one arrives late (${mode})`, async () => {
      let server = createChatServer({ honorAbort });
      globalThis.fetch = server.fetch;
      let panel = createPanel();

      let loadOne = panel._loadChat('one');
      (await server.next('meta', 'one')).answer(meta('one'));
      let latePage = await server.next('page', 'one');

      let loadTwo = panel._loadChat('two');
      (await server.next('meta', 'two')).answer(meta('two'));
      (await server.next('page', 'two')).answer(page('two', 'Hello from chat two'));
      await loadTwo;

      latePage.answer(page('one', 'Hello from chat one'));
      await loadOne;

      assert.deepEqual(texts(panel), ['Hello from chat two']);
      assert.equal(panel.$.chatName, 'Chat two');
      if (honorAbort) assert.equal(latePage.signal?.aborted, true);
    });
  }

  it('keeps chat two when the metadata of chat one arrives late', async () => {
    let server = createChatServer({ honorAbort: false });
    globalThis.fetch = server.fetch;
    let panel = createPanel();

    let loadOne = panel._loadChat('one');
    let lateMeta = await server.next('meta', 'one');
    let loadTwo = panel._loadChat('two');
    (await server.next('meta', 'two')).answer(meta('two'));
    (await server.next('page', 'two')).answer(page('two', 'Hello from chat two'));
    await loadTwo;

    lateMeta.answer({
      ...meta('one'),
      pendingTaskId: 'task-one',
    });
    // Without the guard the late load would go on to ask for a page that is never answered here.
    await Promise.race([
      loadOne,
      new Promise((resolve) => setTimeout(resolve, 50)),
    ]);

    assert.equal(panel.$.chatName, 'Chat two');
    assert.deepEqual(texts(panel), ['Hello from chat two']);
    assert.equal(server.requests.some((request) => request.kind === 'page' && request.chatId === 'one'), false);
  });

  it('shows the second visit after A, B, A when the first visit answers last', async () => {
    let server = createChatServer({ honorAbort: false });
    globalThis.fetch = server.fetch;
    let panel = createPanel();

    let firstVisit = panel._loadChat('one');
    (await server.next('meta', 'one')).answer(meta('one'));
    let firstPage = await server.next('page', 'one');

    panel._loadChat('two');
    let secondVisit = panel._loadChat('one');
    (await server.next('meta', 'one')).answer(meta('one'));
    (await server.next('page', 'one')).answer(page('one', 'Newest state of chat one'));
    await secondVisit;

    firstPage.answer(page('one', 'Old state of chat one'));
    await firstVisit;

    assert.deepEqual(texts(panel), ['Newest state of chat one']);
  });

  it('does not show a load error for a chat the user already left', async () => {
    let server = createChatServer({ honorAbort: false });
    globalThis.fetch = server.fetch;
    let panel = createPanel();

    let loadOne = panel._loadChat('one');
    let failing = await server.next('meta', 'one');
    let loadTwo = panel._loadChat('two');
    (await server.next('meta', 'two')).answer(meta('two'));
    (await server.next('page', 'two')).answer(page('two', 'Hello from chat two'));
    await loadTwo;

    failing.answer({
      error: 'chat one failed',
    });
    await loadOne;

    assert.deepEqual(texts(panel), ['Hello from chat two']);
  });

  it('ignores a pull of chat one that finishes after the switch to chat two', async () => {
    let server = createChatServer({ honorAbort: false });
    globalThis.fetch = server.fetch;
    let panel = createPanel();

    let loadOne = panel._loadChat('one');
    (await server.next('meta', 'one')).answer(meta('one'));
    (await server.next('page', 'one')).answer(page('one', 'Hello from chat one'));
    await loadOne;

    let pull = panel._pullVisibleMessageWindow('one');
    (await server.next('meta', 'one')).answer(meta('one'));
    let latePull = await server.next('page', 'one');

    let loadTwo = panel._loadChat('two');
    (await server.next('meta', 'two')).answer(meta('two'));
    (await server.next('page', 'two')).answer(page('two', 'Hello from chat two'));
    await loadTwo;

    latePull.answer(page('one', 'Streamed answer of chat one'));
    await pull;

    assert.deepEqual(texts(panel), ['Hello from chat two']);
    assert.equal(panel.$.chatName, 'Chat two');
  });

  it('does not prepend an older page of chat one to chat two', async () => {
    let server = createChatServer({ honorAbort: false });
    globalThis.fetch = server.fetch;
    let panel = createPanel();

    let loadOne = panel._loadChat('one');
    (await server.next('meta', 'one')).answer(meta('one'));
    (await server.next('page', 'one')).answer(page('one', 'Latest of chat one', {
      start: 1,
      total: 2,
    }));
    await loadOne;

    let older = panel._loadOlderMessageWindow();
    let lateOlder = await server.next('older', 'one');

    let loadTwo = panel._loadChat('two');
    (await server.next('meta', 'two')).answer(meta('two'));
    (await server.next('page', 'two')).answer(page('two', 'Hello from chat two'));
    await loadTwo;

    lateOlder.answer(page('one', 'Older message of chat one'));
    await older;

    assert.deepEqual(texts(panel), ['Hello from chat two']);
  });
});
