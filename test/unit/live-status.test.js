import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, HTMLElement, customElements, Node, Element, DocumentFragment } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  HTMLElement,
  customElements,
  Node,
  Element,
  DocumentFragment,
  location: new URL('http://127.0.0.1/#graph'),
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
});
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};
document.adoptedStyleSheets = [];

/** A /ws/state socket the test opens and drops by hand. */
class FakeSocket {
  static all = [];
  static OPEN = 1;
  constructor(url) {
    this.url = url;
    FakeSocket.all.push(this);
  }
  open() {
    this.onopen?.();
  }
  drop() {
    this.onclose?.();
  }
  close() {}
  send() {}
}
const RealWebSocket = globalThis.WebSocket;
globalThis.WebSocket = /** @type {any} */ (FakeSocket);

const { stateSync } = await import('../../web/state-sync.js');
await import('../../web/components/LiveStatus/LiveStatus.js');
const { tPortal } = await import('../../web/common/localization.js');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  stateSync.disconnect();
});

describe('live updates indicator', () => {
  it('shows a dropped /ws/state connection after the grace time and clears it on reconnect', async () => {
    let indicator = document.createElement('pg-live-status');
    document.body.append(indicator);
    stateSync.connect();
    FakeSocket.all.at(-1).open();
    await delay(10);
    assert.equal(indicator.hasAttribute('disconnected'), false);

    FakeSocket.all.at(-1).drop();
    await delay(300);
    assert.equal(indicator.hasAttribute('disconnected'), false, 'a quick reconnect shows nothing');
    await delay(900);
    assert.equal(indicator.hasAttribute('disconnected'), true);
    assert.equal(indicator.$.statusText, tPortal('live.disconnected'));

    await delay(1000);
    FakeSocket.all.at(-1).open();
    assert.equal(indicator.hasAttribute('disconnected'), false);
    assert.equal(indicator.$.statusText, '');
    indicator.remove();
    globalThis.WebSocket = RealWebSocket;
  });
});

describe('instance list failure', () => {
  it('lets the boot go on, shows the server text with Retry, and Retry loads the list once', async () => {
    let { instanceList } = await import('../../web/common/instance-list.js');
    let RealFetch = globalThis.fetch;
    let requests = 0;
    let releaseRetry;
    let retryGate = new Promise((resolve) => {
      releaseRetry = resolve;
    });
    globalThis.fetch = async (url) => {
      requests += 1;
      assert.equal(String(url), '/api/instances');
      if (requests === 1) return new Response(JSON.stringify({ error: 'instances down' }), { status: 500 });
      await retryGate;
      return new Response(JSON.stringify([{ prefix: '/alpha' }]), { status: 200 });
    };
    let indicator = document.createElement('pg-live-status');
    document.body.append(indicator);
    let applied = [];

    await instanceList.start((list) => applied.push(list));
    let banner = indicator.querySelector('sn-banner[variant="error"]');
    assert.equal(banner.hasAttribute('hidden'), false);
    assert.equal(banner.getAttribute('role'), 'alert');
    assert.equal(indicator.$.instancesText, tPortal('shell.instances.failed', { error: 'instances down' }));
    assert.match(indicator.$.instancesText, /instances down/);
    assert.equal(banner.querySelector('sn-button').textContent.trim(), tPortal('text.retry'));

    indicator.$.onRetry();
    indicator.$.onRetry();
    await delay(0);
    assert.equal(requests, 2, 'a second Retry while loading sends no request');
    assert.equal(banner.hasAttribute('hidden'), false, 'the failure stays shown while Retry loads');
    assert.equal(banner.querySelector('sn-button').hasAttribute('loading'), true);

    releaseRetry();
    await instanceList.retry();
    assert.equal(banner.hasAttribute('hidden'), true);
    assert.equal(banner.querySelector('sn-button').hasAttribute('loading'), false);
    assert.deepEqual(applied, [[{ prefix: '/alpha' }]]);
    indicator.remove();
    globalThis.fetch = RealFetch;
  });
});
