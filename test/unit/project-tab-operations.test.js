import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, HTMLElement, customElements, Node, Element, DocumentFragment, CustomEvent: DomCustomEvent, MutationObserver } = parseHTML('<!doctype html><html><head></head><body><project-tabs></project-tabs></body></html>');
Object.assign(globalThis, {
  window,
  document,
  HTMLElement,
  customElements,
  Node,
  Element,
  DocumentFragment,
  MutationObserver,
  location: new URL('http://127.0.0.1/#explorer?project=a'),
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  getComputedStyle: () => ({
    transitionDuration: '0s',
    animationName: 'none',
    getPropertyValue: () => '',
  }),
});
window.addEventListener ??= () => {};
globalThis.addEventListener ??= window.addEventListener.bind(window);
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};
document.adoptedStyleSheets = [];

const realFetch = globalThis.fetch;
let requests = [];
let failing = new Map();
let held = null;

function respond(status, body) {
  return {
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

globalThis.fetch = async (url, init = {}) => {
  let route = String(url);
  requests.push({ route, body: init.body ? JSON.parse(init.body) : null });
  if (held && route === held.route) await held.promise;
  if (failing.has(route)) return respond(500, { error: failing.get(route) });
  if (route === '/api/projects/tabs/summary') return respond(200, { summary: {} });
  if (route === '/api/projects/history') return respond(200, { projects: dashState.projectHistory, activeIds: dashState.openProjectIds });
  return respond(200, { ok: true });
};

const { state: dashState } = await import('../../web/dashboard-state.js');
await import('../../web/components/ProjectTabs/ProjectTabs.js');

before(async () => {
  dashState.projectHistory = [
    { id: 'a', name: 'Alpha', path: '/fixture/alpha' },
    { id: 'b', name: 'Beta', path: '/fixture/beta' },
  ];
  dashState.openProjectIds = ['a', 'b'];
  await customElements.whenDefined('project-tabs');
  await new Promise((resolve) => setTimeout(resolve, 20));
});

afterEach(() => {
  // A shown toast dismisses itself on a timer; removing it stops the timer.
  document.querySelectorAll('sn-toast').forEach((toast) => toast.remove());
  failing.clear();
  held = null;
  requests = [];
  dashState.openProjectIds = ['a', 'b'];
});

after(() => {
  globalThis.fetch = realFetch;
});

let strip = () => document.querySelector('project-tabs');
let send = (type, detail) => strip().dispatchEvent(new DomCustomEvent(type, { detail, bubbles: true }));
let settle = () => new Promise((resolve) => setTimeout(resolve, 20));
let toastTexts = () => [...document.querySelectorAll('sn-toast')].map((toast) => toast.getAttribute('message'));

function hold(route) {
  let release;
  held = {
    route,
    promise: new Promise((resolve) => {
      release = resolve;
    }),
  };
  return () => release();
}

describe('project tab operations (P4)', () => {
  it('keeps a tab the server failed to hide, busy while it waits, and reports the error', async () => {
    failing.set('/api/projects/close', 'close refused');
    let release = hold('/api/projects/close');
    send('project-tabs-close', { id: 'b' });
    send('project-tabs-close', { id: 'b' });
    await settle();
    assert.equal(strip().getAttribute('aria-busy'), 'true');
    assert.deepEqual(dashState.openProjectIds, ['a', 'b']);
    release();
    await settle();
    assert.equal(requests.filter((request) => request.route === '/api/projects/close').length, 1, 'a double close sends one request');
    assert.deepEqual(dashState.openProjectIds, ['a', 'b']);
    assert.equal(strip().hasAttribute('aria-busy'), false);
    assert.ok(toastTexts().some((text) => text?.includes('close refused')), 'the failure is shown with the server text');
  });

  it('hides a tab only after the server confirmed it', async () => {
    send('project-tabs-close', { id: 'b' });
    await settle();
    assert.deepEqual(dashState.openProjectIds, ['a']);
  });

  it('restores the previous order when saving the new one fails', async () => {
    failing.set('/api/projects/tabs/order', 'order refused');
    send('project-tabs-reorder', { order: ['b', 'a'] });
    assert.deepEqual(dashState.openProjectIds, ['b', 'a'], 'the new order shows at once');
    await settle();
    assert.deepEqual(dashState.openProjectIds, ['a', 'b']);
    assert.ok(toastTexts().some((text) => text?.includes('order refused')));
  });
});
