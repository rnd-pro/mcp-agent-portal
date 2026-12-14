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
  location: new URL('http://127.0.0.1/#explorer'),
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
});
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};

const { CtxPanel } = await import('../../web/panels/CtxPanel/CtxPanel.js');
const { tPortal } = await import('../../web/common/localization.js');

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

/**
 * Answers POST /api/mcp-call for the docs tool.
 * @param {number} status
 * @param {object} body
 */
function answerDocs(status, body) {
  globalThis.fetch = async () => ({
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
}

/** The panel's documentation logic without rendering: the region and content are plain elements. */
function createPanel() {
  let panel = new CtxPanel();
  let ref = {
    region: document.createElement('div'),
    content: document.createElement('div'),
    outline: document.createElement('div'),
  };
  Object.defineProperty(panel, 'ref', { value: ref });
  return { panel, ref };
}

describe('documentation panel load states (P2, S07)', () => {
  it('shows a failed docs load as a failure with the server text, not as "no documentation"', async () => {
    let { panel, ref } = createPanel();
    ref.region.setAttribute('failed-text', tPortal('docs.failed'));
    answerDocs(500, { error: 'docs tool crashed' });
    await panel._loadCtx('src/a.js', '');
    assert.equal(ref.region.getAttribute('state'), 'failed');
    assert.equal(ref.region.getAttribute('error-text'), 'docs tool crashed');
    assert.equal(ref.region.getAttribute('status-text'), 'docs tool crashed');
    assert.equal(ref.content.textContent, '');
    assert.notEqual(tPortal('docs.failed'), tPortal('text.noDocumentationAvailable'));
  });

  it('shows a file without documentation as empty, and documentation as ready', async () => {
    let { panel, ref } = createPanel();
    answerDocs(200, { result: { content: [{ type: 'text', text: JSON.stringify({ docs: '' }) }] } });
    await panel._loadCtx('src/a.js', '');
    assert.equal(ref.region.getAttribute('state'), 'empty');
    assert.equal(ref.region.getAttribute('empty-text'), tPortal('text.noCtxDocumentation'));

    answerDocs(200, { result: { content: [{ type: 'text', text: JSON.stringify({ docs: 'export run()\nRuns it.' }) }] } });
    await panel._loadCtx('src/b.js', '');
    assert.equal(ref.region.getAttribute('state'), 'ready');
    assert.match(ref.content.textContent, /export run\(\)/);
  });

  it('drops a late answer for the previous file', async () => {
    let { panel, ref } = createPanel();
    let release;
    globalThis.fetch = () => new Promise((resolve) => {
      release = () => resolve({
        ok: true,
        status: 200,
        json: async () => ({ result: { content: [{ type: 'text', text: JSON.stringify({ docs: 'late a' }) }] } }),
      });
    });
    let first = panel._loadCtx('src/a.js', '');
    await new Promise((resolve) => setImmediate(resolve));
    let releaseFirst = release;
    answerDocs(200, { result: { content: [{ type: 'text', text: JSON.stringify({ docs: 'export b()' }) }] } });
    await panel._loadCtx('src/b.js', '');
    releaseFirst();
    await first;
    assert.match(ref.content.textContent, /export b\(\)/);
    assert.doesNotMatch(ref.content.textContent, /late a/);
  });
});
