// What a page shows when it starts and the Portal answers the interface theme list: nothing when themes are not offered
// to this page, the notice when the list could not be read.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let dom = parseHTML('<!doctype html><html><head></head><body><main id="main-layout"></main></body></html>');
Object.assign(globalThis, {
  window: dom.window,
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  NodeFilter: dom.NodeFilter,
  location: { search: '', hash: '', pathname: '/' },
});

const { startInterfaceTheme } = await import('../../web/common/interface-theme-start.js');
const { fetchInterfaceStatus } = await import('../../web/common/interface-theme-gallery.js');

let savedFetch;

beforeEach(() => {
  savedFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = savedFetch;
  document.getElementById('interface-theme-notice')?.remove();
});

function answer(status, body = {}) {
  globalThis.fetch = async () => new Response(JSON.stringify(body), { status });
}

function noticeShown() {
  let notice = document.getElementById('interface-theme-notice');
  return Boolean(notice) && !notice.hidden;
}

describe('a page that interface themes are not offered to', () => {
  for (let [status, body] of [[403, { error: 'loopback client required' }], [404, { error: 'Not found' }]]) {
    it(`keeps the built-in interface without a notice on ${status}`, async () => {
      answer(status, body);
      assert.deepEqual(await startInterfaceTheme(), { state: 'standard', reason: null });
      assert.equal(noticeShown(), false);
      assert.deepEqual(await fetchInterfaceStatus(), { ok: true, themes: [], selection: null });
    });
  }
});

describe('a theme list that could not be read', () => {
  let failures = {
    'a server error': () => answer(500, { error: 'broken' }),
    'a network error': () => {
      globalThis.fetch = async () => {
        throw new TypeError('Failed to fetch');
      };
    },
  };
  for (let [name, fail] of Object.entries(failures)) {
    it(`shows the notice after ${name}`, async () => {
      fail();
      assert.equal((await startInterfaceTheme()).reason, 'status-unavailable');
      assert.equal(noticeShown(), true);
      assert.equal((await fetchInterfaceStatus()).ok, false);
    });
  }
});
