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
      fail(status, error) {
        resolve({
          ok: false,
          status,
          json: async () => ({ error }),
          text: async () => JSON.stringify({ error }),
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
    meta: meta(chatId),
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
      let latePage = await server.next('page', 'one');

      let loadTwo = panel._loadChat('two');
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
    // Older servers omit the metadata from the page. Only that case needs a second request.
    let withoutMeta = page('one', 'Old chat');
    delete withoutMeta.meta;
    (await server.next('page', 'one')).answer(withoutMeta);
    let lateMeta = await server.next('meta', 'one');
    let loadTwo = panel._loadChat('two');
    (await server.next('page', 'two')).answer(page('two', 'Hello from chat two'));
    await loadTwo;

    lateMeta.answer({
      ...meta('one'),
      pendingTaskId: 'task-one',
    });
    await loadOne;

    assert.equal(panel.$.chatName, 'Chat two');
    assert.deepEqual(texts(panel), ['Hello from chat two']);
    assert.equal(server.requests.filter(request => request.kind === 'page' && request.chatId === 'one').length, 1);
  });

  it('shows the second visit after A, B, A when the first visit answers last', async () => {
    let server = createChatServer({ honorAbort: false });
    globalThis.fetch = server.fetch;
    let panel = createPanel();

    let firstVisit = panel._loadChat('one');
    let firstPage = await server.next('page', 'one');

    panel._loadChat('two');
    let secondVisit = panel._loadChat('one');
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
    let failing = await server.next('page', 'one');
    let loadTwo = panel._loadChat('two');
    (await server.next('page', 'two')).answer(page('two', 'Hello from chat two'));
    await loadTwo;

    failing.fail(500, 'chat one failed');
    await loadOne;

    assert.deepEqual(texts(panel), ['Hello from chat two']);
  });

  it('ignores a pull of chat one that finishes after the switch to chat two', async () => {
    let server = createChatServer({ honorAbort: false });
    globalThis.fetch = server.fetch;
    let panel = createPanel();

    let loadOne = panel._loadChat('one');
    (await server.next('page', 'one')).answer(page('one', 'Hello from chat one'));
    await loadOne;

    let pull = panel._pullVisibleMessageWindow('one');
    let latePull = await server.next('page', 'one');

    let loadTwo = panel._loadChat('two');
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
    (await server.next('page', 'one')).answer(page('one', 'Latest of chat one', {
      start: 1,
      total: 2,
    }));
    await loadOne;

    let older = panel._loadOlderMessageWindow();
    let lateOlder = await server.next('older', 'one');

    let loadTwo = panel._loadChat('two');
    (await server.next('page', 'two')).answer(page('two', 'Hello from chat two'));
    await loadTwo;

    lateOlder.answer(page('one', 'Older message of chat one'));
    await older;

    assert.deepEqual(texts(panel), ['Hello from chat two']);
  });

  it('joins an earlier page to a moving tail only within the same journal', async () => {
    let server = createChatServer();
    globalThis.fetch = server.fetch;
    let panel = createPanel();
    let row = (start, total, sessionId = 'portal') => ({
      ...page('one', 'Row ' + start, { start, total }),
      hasAfter: start + 1 < total,
      control: { sessionId, lastJournalSeq: total },
    });
    let load = panel._loadChat('one');
    (await server.next('page', 'one')).answer(row(2, 3));
    await load;

    let older = panel._loadOlderMessageWindow();
    let pending = await server.next('older', 'one');
    assert.equal(pending.body.before, 2);
    let update = panel._pullVisibleMessageWindow('one');
    (await server.next('page', 'one')).answer(row(3, 4));
    await update;
    pending.answer(row(1, 3));
    await older;

    assert.deepEqual(texts(panel), ['Row 1', 'Row 2', 'Row 3']);
    assert.deepEqual(panel.$.messageWindow, {
      startIndex: 1, start: 1, end: 4, count: 3, totalItems: 4, hasOlder: true, hasNewer: false,
    });
    let next = panel._loadOlderMessageWindow();
    let stale = await server.next('older', 'one');
    assert.equal(stale.body.before, 1);
    stale.answer(row(0, 4, 'replaced'));
    await next;
    assert.deepEqual(texts(panel), ['Row 1', 'Row 2', 'Row 3']);
  });
});

/** A panel with a workspace that records the load states the panel gives it. */
function createPanelWithWorkspace() {
  let panel = createPanel();
  let workspace = {
    loads: [],
    setLoadState(load) {
      this.loads.push(load);
    },
    get last() {
      return this.loads.at(-1);
    },
  };
  panel._getWorkspace = () => workspace;
  return { panel, workspace };
}

describe('AgentChat chat switch (scenario S17)', () => {
  it('removes the previous chat messages as soon as another chat is selected', async () => {
    let server = createChatServer();
    globalThis.fetch = server.fetch;
    let { panel, workspace } = createPanelWithWorkspace();

    let loadOne = panel._loadChat('one');
    (await server.next('page', 'one')).answer(page('one', 'Hello from chat one'));
    await loadOne;
    assert.deepEqual(texts(panel), ['Hello from chat one']);
    assert.equal(workspace.last.state, 'ready');

    let loadTwo = panel._loadChat('two');
    assert.deepEqual(texts(panel), [], 'chat one is gone while chat two loads');
    assert.equal(workspace.last.state, 'loading');
    assert.equal(panel._chatLoadPending, true);

    (await server.next('page', 'two')).answer(page('two', 'Hello from chat two'));
    await loadTwo;
    assert.deepEqual(texts(panel), ['Hello from chat two']);
    assert.equal(workspace.last.state, 'ready');
    assert.equal(panel._chatLoadPending, false);
  });

  it('keeps the open chat messages while the same chat reloads, also when the reload fails', async () => {
    let server = createChatServer();
    globalThis.fetch = server.fetch;
    let { panel, workspace } = createPanelWithWorkspace();

    let load = panel._loadChat('one');
    (await server.next('page', 'one')).answer(page('one', 'Hello from chat one'));
    await load;

    let reload = panel._loadChat('one');
    assert.deepEqual(texts(panel), ['Hello from chat one']);
    assert.equal(workspace.last.state, 'refreshing');
    (await server.next('page', 'one')).fail(500, 'Chat store unavailable');
    await reload;

    assert.deepEqual(texts(panel), ['Hello from chat one']);
    assert.equal(workspace.last.state, 'ready');
    assert.equal(workspace.last.errorText, 'Chat store unavailable');
  });

  it('shows a failed first load with the server text and loads again on retry', async () => {
    let server = createChatServer();
    globalThis.fetch = server.fetch;
    let { panel, workspace } = createPanelWithWorkspace();

    let load = panel._loadChat('one');
    (await server.next('page', 'one')).fail(500, 'Message page unavailable');
    await load;

    assert.deepEqual(texts(panel), [], 'no error text is shown as a chat message');
    assert.equal(workspace.last.state, 'failed');
    assert.equal(workspace.last.errorText, 'Message page unavailable');
    assert.ok(workspace.last.failedText);
    assert.ok(workspace.last.retryText);

    panel._retryChatLoad();
    assert.equal(workspace.last.state, 'loading');
    (await server.next('page', 'one')).answer(page('one', 'Hello from chat one'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(texts(panel), ['Hello from chat one']);
    assert.equal(workspace.last.state, 'ready');
  });
});

describe('AgentChat tool events after a chat switch (#50)', () => {
  /** Chat one's page after a consultation answer was stored in it. */
  function pageWithEvent(chatId) {
    return {
      ...page(chatId, `Hello from chat ${chatId}`, { total: 2 }),
      end: 2,
      messages: [
        {
          role: 'user',
          text: `Hello from chat ${chatId}`,
        },
        {
          role: 'event',
          id: 'event-1',
          key: 'consultation:fixture',
          class: 'observed',
          kind: 'consultation',
          type: 'consultation',
          source: 'agent-pool',
          details: {
            verdict: 'AGREE',
          },
        },
      ],
    };
  }

  let eventTypes = (panel) => panel.$.messages.filter((message) => message.role === 'event').map((message) => message.type);
  // The panel waits 150 ms before it refreshes a chat after an update notice.
  let settle = () => new Promise((resolve) => setTimeout(resolve, 200));

  async function openChat(server, panel, chatId) {
    let load = panel._loadChat(chatId);
    (await server.next('page', chatId)).answer(page(chatId, `Hello from chat ${chatId}`));
    await load;
  }

  it('shows an event stored in the open chat after its update notice', async () => {
    let server = createChatServer({ honorAbort: false });
    globalThis.fetch = server.fetch;
    let panel = createPanel();
    await openChat(server, panel, 'one');

    panel._handleExternalChatUpdate({ id: 'one' });
    await settle();
    (await server.next('page', 'one')).answer(pageWithEvent('one'));
    await settle();

    assert.deepEqual(eventTypes(panel), ['consultation']);
  });

  it('ignores the update notice of another chat', async () => {
    let server = createChatServer({ honorAbort: false });
    globalThis.fetch = server.fetch;
    let panel = createPanel();
    await openChat(server, panel, 'two');

    panel._handleExternalChatUpdate({ id: 'one' });
    await settle();

    assert.equal(server.requests.some((request) => request.chatId === 'one'), false);
    assert.deepEqual(texts(panel), ['Hello from chat two']);
    assert.deepEqual(eventTypes(panel), []);
  });

  it('does not show chat one\'s event when its refresh answers after the switch to chat two', async () => {
    let server = createChatServer({ honorAbort: false });
    globalThis.fetch = server.fetch;
    let panel = createPanel();
    await openChat(server, panel, 'one');

    panel._handleExternalChatUpdate({ id: 'one' });
    await settle();
    let latePage = await server.next('page', 'one');

    await openChat(server, panel, 'two');
    latePage.answer(pageWithEvent('one'));
    await settle();

    assert.deepEqual(texts(panel), ['Hello from chat two']);
    assert.deepEqual(eventTypes(panel), []);
    assert.equal(panel.$.chatName, 'Chat two');
  });
});
