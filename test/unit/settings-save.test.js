import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, HTMLElement, customElements, Node } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  HTMLElement,
  customElements,
  Node,
  location: new URL('http://127.0.0.1/#settings'),
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
});
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};

const { SettingsPanel } = await import('../../web/panels/SettingsPanel/SettingsPanel.js');
const { tPortal } = await import('../../web/common/localization.js');

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A settings server whose POST answers the test releases by hand. */
function createSettingsServer() {
  let posts = [];
  globalThis.fetch = (url, init = {}) => new Promise((resolve) => {
    posts.push({
      url,
      body: JSON.parse(init.body || '{}'),
      answer(status, body) {
        resolve({
          ok: status < 400,
          status,
          json: async () => body,
          text: async () => JSON.stringify(body),
        });
      },
    });
  });
  return {
    posts,
    async next() {
      for (let attempt = 0; attempt < 100 && !posts.length; attempt += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      return posts.at(-1);
    },
  };
}

/** The panel's save logic without rendering: refs are plain stand-ins for its inputs, button and status line. */
function createPanel() {
  let panel = new SettingsPanel();
  let button = {
    textContent: 'Save',
    loading: false,
  };
  let status = {
    textContent: '',
    dataset: {},
    hidden: true,
  };
  let inputs = new Map();
  let ref = new Proxy({
    saveSettingsBtn: button,
    saveStatus: status,
  }, {
    get(target, key) {
      if (key in target) return target[key];
      if (!inputs.has(key)) inputs.set(key, { value: '', checked: false });
      return inputs.get(key);
    },
  });
  Object.defineProperty(panel, 'ref', { value: ref });
  return { panel, button, status };
}

describe('Settings save (scenario S22)', () => {
  it('reports a failed save with the server text and never shows Saved', async () => {
    let server = createSettingsServer();
    let { panel, button, status } = createPanel();

    let saving = panel.saveSettings();
    (await server.next()).answer(500, { error: 'Settings file is read-only' });
    await saving;

    assert.notEqual(button.textContent, tPortal('text.savedRestart'));
    assert.equal(status.hidden, false);
    assert.match(status.textContent, /Settings file is read-only/);
    assert.equal(status.dataset.status, 'error');
    assert.equal(button.loading, false);
  });

  it('shows Saved only after the server confirmed and sends one request for a double press', async () => {
    let server = createSettingsServer();
    let { panel, button, status } = createPanel();

    let first = panel.saveSettings();
    let second = panel.saveSettings();
    let post = await server.next();
    assert.equal(button.loading, true);
    assert.notEqual(button.textContent, tPortal('text.savedRestart'), 'no Saved before the answer');

    post.answer(200, { ok: true });
    await Promise.all([first, second]);

    assert.equal(server.posts.length, 1);
    assert.equal(button.textContent, tPortal('text.savedRestart'));
    assert.equal(status.hidden, true);
    assert.equal(button.loading, false);
  });
});
