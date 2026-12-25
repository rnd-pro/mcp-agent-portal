import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mergeCatalog } from '../../web/common/theme-catalog.js';
import { canApply, goBack, switchLook } from '../../web/common/theme-gallery-apply.js';

const STORAGE_KEY = 'agentPortal.theme';
const REGISTER_KEY = STORAGE_KEY + '::geometry-register';
const DEFAULT_STATE = { themeVariant: 'default', mode: 'dark', chroma: 54, outline: 38 };

let originalStorage;
let storage;

beforeEach(() => {
  originalStorage = globalThis.localStorage;
  storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
});

afterEach(() => {
  globalThis.localStorage = originalStorage;
});

function fakeWidget(initial, { failFirstSet = false } = {}) {
  let state = { ...initial };
  let attrs = { 'data-cascade-theme-variant': initial.themeVariant };
  let failures = failFirstSet ? 1 : 0;
  storage.set(STORAGE_KEY, JSON.stringify(state));
  let widget = {
    storageKey: STORAGE_KEY,
    defaultState: DEFAULT_STATE,
    targetSelector: '',
    ownerDocument: {
      documentElement: { getAttribute: (name) => attrs[name] ?? null },
      querySelector: () => null,
    },
    get state() {
      return { ...state };
    },
    setState(next) {
      if (failures > 0) {
        failures -= 1;
        throw new Error('storage refused');
      }
      let { register, ...rest } = next;
      state = { ...rest };
      if (register !== undefined) {
        if (register === '') storage.delete(REGISTER_KEY);
        else storage.set(REGISTER_KEY, register);
      }
      storage.set(STORAGE_KEY, JSON.stringify(state));
      attrs['data-cascade-theme-variant'] = state.themeVariant;
    },
  };
  return widget;
}

function built(id) {
  let catalog = mergeCatalog({ families: [], entries: [], ideas: [] });
  return catalog.entries.find((item) => item.id === id);
}

const conceptRecord = {
  contract: 1,
  id: 'sample-concept',
  family: 'sample',
  name: 'Sample concept',
  description: 'Invented concept.',
  state: 'available',
  apply: { type: 'cascade', variant: 'modern' },
  colourModes: null,
  thumbnail: { src: 'sample.webp', alt: 'Sample' },
};

test('a folder record that claims to be available is still refused by the Portal', () => {
  let catalog = mergeCatalog({ families: [], entries: [conceptRecord], ideas: [] });
  let entry = catalog.entries.find((item) => item.id === 'sample-concept');
  assert.equal(canApply(entry), false);
  let widget = fakeWidget({ ...DEFAULT_STATE });
  assert.throws(() => switchLook(entry, widget, 'dark'), /look-not-available/);
  assert.equal(widget.state.themeVariant, 'default');
});

test('applying a built-in look gives the look state and does not mix in adjusted colours', () => {
  let modern = built('portal-modern');
  let widget = fakeWidget({ ...DEFAULT_STATE, chroma: 31, outline: 12 });
  switchLook(modern, widget, 'light');
  assert.equal(widget.state.themeVariant, 'modern');
  assert.equal(widget.state.mode, 'light');
  assert.notEqual(widget.state.chroma, 31);
  assert.equal(storage.has(REGISTER_KEY), false);
});

test('go back restores adjusted colours and a geometry register set before the switch', () => {
  let modern = built('portal-modern');
  let adjusted = { ...DEFAULT_STATE, chroma: 31, outline: 12 };
  let widget = fakeWidget(adjusted);
  storage.set(REGISTER_KEY, 'product');
  switchLook(modern, widget, 'light');
  assert.equal(goBack(widget), true);
  assert.deepEqual(widget.state, adjusted);
  assert.equal(storage.get(REGISTER_KEY), 'product');
});

test('no register before the switch means none after go back', () => {
  let modern = built('portal-modern');
  let widget = fakeWidget({ ...DEFAULT_STATE, chroma: 31 });
  switchLook(modern, widget, 'dark');
  goBack(widget);
  assert.equal(storage.has(REGISTER_KEY), false);
  assert.equal(widget.state.chroma, 31);
});

test('a save that is not stored fails, and the previous state is restored', () => {
  let modern = built('portal-modern');
  let adjusted = { ...DEFAULT_STATE, chroma: 31, outline: 12 };
  let widget = fakeWidget(adjusted, { failFirstSet: true });
  assert.throws(() => switchLook(modern, widget, 'dark'), /storage refused/);
  assert.deepEqual(widget.state, adjusted);
  assert.equal(JSON.parse(storage.get(STORAGE_KEY)).chroma, 31);
});
