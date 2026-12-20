// Chat delete from the chat sidebar and from the chat list, under linkedom with the app dialog and a stubbed fetch.
// Before: the sidebar deleted at once without asking, and the list cleared the active chat and said nothing when the
// server refused the delete.
import { afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, HTMLElement, customElements, Node, NodeFilter, Element, DocumentFragment, CustomEvent: DomCustomEvent, Event, MutationObserver } = parseHTML('<!doctype html><html><head></head><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  HTMLElement,
  customElements,
  Node,
  NodeFilter,
  Element,
  DocumentFragment,
  Event,
  MutationObserver,
  location: new URL('http://127.0.0.1/#dashboard?chat=chat-a'),
  history: {
    replaceState: (_state, _title, url) => {
      globalThis.location.hash = new URL(String(url), globalThis.location.href).hash;
    },
    pushState: () => {},
  },
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  getComputedStyle: () => ({
    transitionDuration: '0s',
    animationName: 'none',
    getPropertyValue: () => '',
  }),
});
globalThis.CustomEvent ??= DomCustomEvent;
window.addEventListener ??= () => {};
globalThis.addEventListener ??= window.addEventListener.bind(window);
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};
document.adoptedStyleSheets = [];

const realFetch = globalThis.fetch;
/** @type {Array<{ url: string, body: any }>} */
let requests = [];
let answer = { status: 200, body: { ok: true } };

globalThis.fetch = async (url, init = {}) => {
  let path = String(url);
  let body = init.body ? JSON.parse(String(init.body)) : null;
  if (path === '/api/chats/delete') requests.push({ url: path, body });
  let { status, body: payload } = path === '/api/chats/delete' ? answer : { status: 200, body: { chats: [] } };
  return /** @type {any} */ ({
    ok: status < 400,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  });
};

let tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
let dialogs = () => [...document.querySelectorAll('dialog.sn-dialog-confirm')];
/**
 * @param {'confirm' | 'cancel'} action
 */
function answerDialog(action) {
  let button = /** @type {any} */ (dialogs()[0]?.querySelector(`[data-dialog-action="${action}"]`));
  assert.ok(button, 'a confirmation dialog is open');
  button.onclick();
}

/** @type {any} */
let dashState;
/** @type {any} */
let ChatSidebar;
/** @type {any} */
let ChatList;

describe('chat delete', () => {
  before(async () => {
    ({ state: dashState } = await import('../../web/dashboard-state.js'));
    ({ ChatSidebar } = await import('../../web/components/ChatSidebar/ChatSidebar.js'));
    ({ ChatList } = await import('../../web/panels/ChatList/ChatList.js'));
  });

  afterEach(() => {
    requests = [];
    answer = { status: 200, body: { ok: true } };
    for (let dialog of dialogs()) dialog.remove();
    for (let toast of document.querySelectorAll('sn-toast')) toast.remove();
  });

  it('asks before the sidebar deletes, and a cancel sends nothing', async () => {
    dashState.chats = [{ id: 'chat-a', name: 'Release notes' }];
    let refreshed = 0;
    let sidebar = { _fetchChats: () => { refreshed += 1; } };
    let pending = ChatSidebar.prototype._deleteChat.call(sidebar, 'chat-a');
    await tick();
    assert.equal(requests.length, 0, 'no request before the answer');
    assert.equal(dialogs().length, 1);
    assert.match(dialogs()[0].textContent, /Release notes/);
    answerDialog('cancel');
    await pending;
    assert.equal(requests.length, 0);
    assert.equal(refreshed, 0);
  });

  it('opens one dialog for a double click and deletes once after the confirmation', async () => {
    dashState.chats = [{ id: 'chat-a', name: 'Release notes' }];
    dashState.activeChatId = 'chat-a';
    let refreshed = 0;
    let sidebar = { _fetchChats: () => { refreshed += 1; } };
    let first = ChatSidebar.prototype._deleteChat.call(sidebar, 'chat-a');
    let second = ChatSidebar.prototype._deleteChat.call(sidebar, 'chat-a');
    await tick();
    assert.equal(dialogs().length, 1);
    answerDialog('confirm');
    await Promise.all([first, second]);
    assert.deepEqual(requests.map((request) => request.body), [{ id: 'chat-a' }]);
    assert.equal(dashState.activeChatId, null);
    assert.equal(refreshed, 1);
  });

  it('keeps the chat selected and shows the server text when the list delete fails', async () => {
    dashState.activeChatId = 'chat-b';
    answer = { status: 400, body: { error: 'chat is running' } };
    let refreshed = 0;
    let list = { _fetchChats: () => { refreshed += 1; } };
    let host = { $: { id: 'chat-b', name: 'Spec review' } };
    let pending = ChatList.prototype._deleteChat.call(list, host);
    await tick();
    answerDialog('confirm');
    await pending;
    await tick();
    assert.equal(requests.length, 1);
    assert.equal(dashState.activeChatId, 'chat-b');
    assert.equal(refreshed, 0);
    let toast = document.querySelector('sn-toast');
    assert.ok(toast, 'an error notice is shown');
    assert.equal(toast.getAttribute('variant'), 'error');
    assert.match(toast.getAttribute('message') || '', /chat is running/);
  });
});

process.on('exit', () => {
  globalThis.fetch = realFetch;
});
