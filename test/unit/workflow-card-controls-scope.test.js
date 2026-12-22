import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

class TestCSSStyleSheet {
  replaceSync(text) {
    this.cssText = String(text || '');
  }
}

let { window } = parseHTML('<!doctype html><html><body></body></html>');
let { document } = window;
Object.assign(globalThis, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  Element: window.Element,
  customElements: window.customElements,
  Node: window.Node,
  Event: window.Event,
  CustomEvent: window.CustomEvent,
  MutationObserver: window.MutationObserver,
  Option: window.Option ?? function Option(text = '', value = text, _defaultSelected = false, selected = false) {
    let option = window.document.createElement('option');
    option.textContent = String(text);
    option.value = String(value);
    option.selected = Boolean(selected);
    return option;
  },
  CSSStyleSheet: TestCSSStyleSheet,
  getComputedStyle: () => ({
    transitionDuration: '0s',
    animationDuration: '0s',
    getPropertyValue: () => '',
  }),
  CSS: {
    escape: (value) => String(value),
  },
});
window.document.adoptedStyleSheets = [];

const { createInspectorControls } = await import('../../web/panels/WorkflowBoard/workflow-card-inspector-controls.js');
const { tPortal } = await import('../../web/common/localization.js');

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A controls server whose answers the test releases by hand. */
function createControlsServer() {
  let requests = [];
  globalThis.fetch = (url, init = {}) => new Promise((resolve) => {
    requests.push({
      url: String(url),
      body: JSON.parse(init.body || '{}'),
      answer(body) {
        resolve({
          ok: true,
          status: 200,
          json: async () => body,
        });
      },
    });
  });
  return {
    requests,
    async request(count) {
      for (let attempt = 0; attempt < 100 && requests.length < count; attempt += 1) await tick();
      return requests[count - 1];
    },
  };
}

function controlsList(cardId) {
  return {
    cardId,
    version: 1,
    actions: [
      {
        action: 'pause_branch',
        available: true,
      },
    ],
  };
}

function setup() {
  let host = document.createElement('div');
  document.body.append(host);
  let controls = createInspectorControls(host);
  let view = host.querySelector('pg-wci-controls');
  let actions = view.ref.actions;
  let status = view.ref.status;
  let previewBtn = view.ref.previewBtn;
  let applyBtn = view.ref.applyBtn;
  return {
    controls,
    actions,
    status,
    previewBtn,
    applyBtn,
  };
}

describe('Card inspector owner controls (H10 to H12)', () => {
  it('drops the previous card actions at once and ignores a late list for it', async () => {
    let server = createControlsServer();
    let view = setup();

    view.controls.show({ id: 'card-a' });
    (await server.request(1)).answer(controlsList('card-a'));
    await tick();
    assert.equal(view.actions.children.length, 1);

    view.controls.show({ id: 'card-b' });
    assert.equal(view.actions.children.length, 0, 'no action of card A stays pressable for card B');
    assert.equal(view.status.textContent, tPortal('controls.loading'));

    view.controls.show({ id: 'card-a' });
    view.controls.show({ id: 'card-b' });
    (await server.request(4)).answer(controlsList('card-b'));
    server.requests[2].answer(controlsList('card-a'));
    server.requests[1].answer(controlsList('card-b'));
    await tick();
    assert.equal(view.actions.children.length, 1);
    assert.equal(view.status.textContent, '');
  });

  it('keeps the answer of an apply for card A out of card B', async () => {
    let server = createControlsServer();
    let view = setup();

    view.controls.show({ id: 'card-a' });
    (await server.request(1)).answer(controlsList('card-a'));
    await tick();
    view.actions.children[0].querySelector('sn-button').click();
    view.applyBtn.disabled = false;
    view.applyBtn.click();
    let apply = await server.request(2);
    assert.equal(apply.body.cardId, 'card-a');
    assert.equal(view.applyBtn.getAttribute('aria-busy'), 'true');

    view.controls.show({ id: 'card-b' });
    (await server.request(3)).answer(controlsList('card-b'));
    apply.answer({
      ok: true,
      status: 'applied',
    });
    await tick();
    await tick();

    assert.equal(server.requests.length, 3, 'no list refresh for card A after the apply');
    assert.notEqual(view.status.textContent, tPortal('controls.status.applied'));
    assert.equal(view.applyBtn.hasAttribute('aria-busy'), false);
  });
});
