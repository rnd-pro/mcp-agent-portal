import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTextEditTracker, isCountedTextField } from '../../web/common/unsaved-text.js';

/**
 * @param {Record<string, unknown>} [overrides]
 * @returns {Record<string, any>}
 */
function field(overrides = {}) {
  let attrs = { ...(overrides.attrs ?? {}) };
  return {
    tagName: 'INPUT',
    type: 'text',
    value: '',
    isContentEditable: false,
    isConnected: true,
    scoped: true,
    ...overrides,
    attrs,
    hasAttribute(name) {
      return Object.hasOwn(attrs, name);
    },
    getAttribute(name) {
      return attrs[name] ?? null;
    },
  };
}

const scope = { contains: (node) => node.scoped !== false };

/**
 * Records the field before an edit and applies the edit, as beforeinput followed by the change does.
 * @param {ReturnType<typeof createTextEditTracker>} tracker
 * @param {Record<string, any>} node
 * @param {string} value
 */
function edit(tracker, node, value) {
  tracker.record(node);
  node.value = value;
}

test('a typed text field inside the left interface is counted', () => {
  let tracker = createTextEditTracker();
  let settings = field();
  edit(tracker, settings, 'draft');
  assert.deepEqual(tracker.unsavedFields(scope), [settings]);
});

test('password and contenteditable text are counted', () => {
  let tracker = createTextEditTracker();
  let password = field({ type: 'password' });
  let editable = field({ tagName: 'DIV', isContentEditable: true, textContent: '' });
  edit(tracker, password, 'secret');
  tracker.record(editable);
  editable.textContent = 'note';
  assert.deepEqual(tracker.unsavedFields(scope), [password, editable]);
});

test('a field edited and then restored to its earlier text is not counted', () => {
  let tracker = createTextEditTracker();
  let settings = field();
  edit(tracker, settings, 'draft');
  edit(tracker, settings, '');
  assert.deepEqual(tracker.unsavedFields(scope), []);
});

test('an emptied field is not counted, and a field typed again is counted again', () => {
  let tracker = createTextEditTracker();
  let settings = field();
  edit(tracker, settings, 'a');
  edit(tracker, settings, '');
  assert.deepEqual(tracker.unsavedFields(scope), []);
  edit(tracker, settings, 'b');
  assert.deepEqual(tracker.unsavedFields(scope), [settings]);
});

test('kept fields and search fields are not counted', () => {
  let tracker = createTextEditTracker();
  let composer = field({ tagName: 'TEXTAREA', attrs: { 'data-keeps-text': '' } });
  let search = field({ type: 'search' });
  let role = field({ attrs: { role: 'searchbox' } });
  edit(tracker, composer, 'message');
  edit(tracker, search, 'query');
  edit(tracker, role, 'query');
  assert.equal(isCountedTextField(composer), false);
  assert.equal(isCountedTextField(search), false);
  assert.deepEqual(tracker.unsavedFields(scope), []);
});

test('a removed field and a field outside the left interface are not counted', () => {
  let tracker = createTextEditTracker();
  let removed = field();
  let outside = field({ scoped: false });
  edit(tracker, removed, 'typed');
  edit(tracker, outside, 'typed');
  removed.isConnected = false;
  assert.deepEqual(tracker.unsavedFields(scope), []);
});

test('the emergency shortcut returns to the standard interface without asking', async () => {
  let calls = [];
  let listeners = [];
  let notices = [];
  let savedWindow = globalThis.window;
  let savedDocument = globalThis.document;
  let savedFetch = globalThis.fetch;
  let inert = () => ({ append() {}, setAttribute() {}, remove() {}, querySelector: () => null, querySelectorAll: () => [] });
  globalThis.window = { addEventListener: (type, handler) => listeners.push({ type, handler }) };
  globalThis.document = {
    addEventListener() {},
    dispatchEvent() {},
    getElementById: () => null,
    querySelectorAll: () => [],
    createElement: () => {
      let element = inert();
      Object.defineProperty(element, 'id', { set: (value) => notices.push(value) });
      return element;
    },
    head: inert(),
    body: inert(),
  };
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ ok: true, saved: true }) };
  };
  try {
    let start = await import('../../web/common/interface-theme-start.js');
    start.installWayBackShortcut();
    let keydown = listeners.find((item) => item.type === 'keydown');
    keydown.handler({ ctrlKey: true, altKey: true, shiftKey: true, code: 'Digit0', preventDefault() {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(calls.some((url) => url.endsWith('/api/interface-themes/standard')), `calls: ${calls.join(', ')}`);
    assert.equal(notices.includes('interface-theme-notice'), false);
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDocument;
    globalThis.fetch = savedFetch;
  }
});

test('a field inside a shadow root is inside the scope through its host', () => {
  let tracker = createTextEditTracker();
  let host = { scoped: true, getRootNode: () => ({ host: null }) };
  let shadowField = field({ scoped: false });
  shadowField.getRootNode = () => ({ host });
  edit(tracker, shadowField, 'typed');
  assert.deepEqual(tracker.unsavedFields(scope), [shadowField]);
});
