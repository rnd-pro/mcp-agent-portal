// Google Workspace settings card under linkedom with a stubbed /api/google-workspace. Before: a permission change
// sent a PUT while the selects stayed usable (a second change sent a second PUT), the card was never busy, and a
// refused change left the select on the value the server did not store.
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
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  getComputedStyle: () => ({
    transitionDuration: '0s',
    animationName: 'none',
    getPropertyValue: () => '',
  }),
});
globalThis.CustomEvent ??= DomCustomEvent;
// linkedom's select value has no setter: keep it on the selected option, like a browser does.
Object.defineProperty(window.HTMLSelectElement.prototype, 'value', {
  configurable: true,
  get() {
    let option = this.querySelector('option[selected]') || this.querySelector('option');
    return option?.getAttribute('value') ?? '';
  },
  set(value) {
    for (let option of this.querySelectorAll('option')) option.toggleAttribute('selected', option.getAttribute('value') === value);
  },
});
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};
document.adoptedStyleSheets = [];

const STATUS = {
  method: 'oauth',
  clientConfigured: true,
  signedIn: true,
  account: 'fixture account',
  clientId: 'fixture-client',
  secretStorage: 'keychain',
  usage: {
    dailyLimit: 100,
    products: {},
  },
  permissions: {
    queue: {
      sheets: 'read',
    },
  },
};

/** @type {Array<{ method: string, path: string, body: any }>} */
let requests = [];
/** @type {((answer: { status: number, body: any }) => void) | null} */
let releaseHeld = null;

globalThis.fetch = async (url, init = {}) => {
  let method = init.method || 'GET';
  let path = String(url).replace('/api/google-workspace', '');
  requests.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : null });
  let answer = path === '/status'
    ? { status: 200, body: STATUS }
    : await new Promise((resolve) => {
      releaseHeld = resolve;
    });
  return /** @type {any} */ ({
    ok: answer.status < 400,
    status: answer.status,
    json: async () => answer.body,
  });
};

let tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** @type {any} */
let card;
let queueSheets = () => /** @type {any} */ (card.querySelector('select[name="queue.sheets"]'));
let snCard = () => card.querySelector('sn-card');

/**
 * @param {string} value
 */
function choose(value) {
  let select = queueSheets();
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('Google Workspace settings actions', () => {
  before(async () => {
    await import('../../web/components/GoogleWorkspaceSettings/GoogleWorkspaceSettings.js');
  });

  afterEach(() => {
    card?.remove();
    requests = [];
    releaseHeld = null;
  });

  async function mount() {
    card = document.createElement('pg-google-workspace-settings');
    document.body.append(card);
    await tick(10);
    assert.equal(queueSheets().value, 'read');
  }

  it('locks the card while a permission change is saved and sends one change at a time', async () => {
    await mount();
    choose('write');
    await tick(10);
    assert.equal(snCard().getAttribute('aria-busy'), 'true');
    assert.ok(queueSheets().hasAttribute('disabled'), 'selects are disabled while saving');
    choose('none');
    await tick(10);
    assert.equal(requests.filter((request) => request.method === 'PUT').length, 1);
    releaseHeld?.({ status: 200, body: STATUS });
    await tick(10);
    assert.equal(snCard().getAttribute('aria-busy'), 'false');
    assert.ok(!queueSheets().hasAttribute('disabled'));
  });

  it('shows the server text and the stored permission after a refused change', async () => {
    await mount();
    choose('write');
    await tick(10);
    releaseHeld?.({ status: 500, body: { error: 'permissions file is read-only' } });
    await tick(20);
    assert.equal(card.$.messageTone, 'error');
    assert.match(card.$.message, /read-only/);
    assert.equal(queueSheets().value, 'read', 'the select shows the stored value again');
    assert.ok(!queueSheets().hasAttribute('disabled'));
  });

  it('marks the pressed button as loading and keeps the others disabled until the answer', async () => {
    await mount();
    let [, signOut, remove] = /** @type {any[]} */ ([...card.querySelectorAll('.actions sn-button')]);
    card.onSignOut({ currentTarget: signOut });
    await tick(10);
    assert.ok(signOut.hasAttribute('loading'));
    assert.ok(remove.hasAttribute('disabled'));
    card.onRemoveClient({ currentTarget: remove });
    await tick(10);
    assert.deepEqual(requests.filter((request) => request.method !== 'GET').map((request) => request.path), ['/sign-out']);
    releaseHeld?.({ status: 200, body: STATUS });
    await tick(10);
    assert.ok(!signOut.hasAttribute('loading'));
    assert.ok(!remove.hasAttribute('disabled'));
  });
});
