import {
  readJsonCache as readJsonCacheSource,
  writeJsonCache as writeJsonCacheSource,
  readStringCache as readStringCacheSource,
  writeStringCache as writeStringCacheSource,
} from 'symbiote-ui/core';
import { stateSync } from '../state-sync.js';

export function readJsonCache(key) {
  try {
    return readJsonCacheSource(key);
  } catch {
    return undefined;
  }
}

export function writeJsonCache(key, value) {
  try {
    writeJsonCacheSource(key, value);
  } catch {}
}

export function readStringCache(key) {
  try {
    return readStringCacheSource(key);
  } catch {
    return undefined;
  }
}

export function writeStringCache(key, value) {
  try {
    writeStringCacheSource(key, value);
  } catch {}
}

export function readUiValue(path, cacheKey, fallback) {
  let serverValue = stateSync.get(path);
  if (serverValue !== undefined) return serverValue;
  if (cacheKey) {
    let cached = readJsonCache(cacheKey);
    if (cached !== undefined) return cached;
    let raw = readStringCache(cacheKey);
    if (raw !== undefined) return raw;
  }
  return fallback;
}

export function persistUiValue(path, value, cacheKey) {
  if (cacheKey) writeJsonCache(cacheKey, value);
  sendUiValue(path, value);
}

function sendUiValue(path, value, keepalive = false) {
  stateSync.commit([{ op: 'set', path, value }]);
  fetch('/api/ui', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, value }),
    keepalive,
  }).catch(() => {});
}

// A layout settles in several passes (the stored or default tree, then the responsive auto collapse in the next
// frames), so the server gets the settled tree once instead of each pass.
const LAYOUT_SAVE_DELAY_MS = 250;

/** @type {Map<string, { value: any, timer: ReturnType<typeof setTimeout> }>} */
let pendingLayouts = new Map();

export function layoutPathForKey(storageKey) {
  return `layouts/${encodeURIComponent(storageKey)}`;
}

export function readLayout(storageKey) {
  let path = layoutPathForKey(storageKey);
  if (pendingLayouts.has(path)) return pendingLayouts.get(path).value;
  return readUiValue(path, storageKey, undefined);
}

export function persistLayout(storageKey, layoutTree) {
  let path = layoutPathForKey(storageKey);
  writeJsonCache(storageKey, layoutTree);
  clearTimeout(pendingLayouts.get(path)?.timer);
  pendingLayouts.set(path, {
    value: layoutTree,
    timer: setTimeout(() => saveLayout(path), LAYOUT_SAVE_DELAY_MS),
  });
}

function saveLayout(path, keepalive = false) {
  let pending = pendingLayouts.get(path);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingLayouts.delete(path);
  if (JSON.stringify(pending.value) === JSON.stringify(stateSync.get(path))) return;
  sendUiValue(path, pending.value, keepalive);
}

function savePendingLayouts() {
  for (let path of [...pendingLayouts.keys()]) saveLayout(path, true);
}

globalThis.addEventListener?.('pagehide', savePendingLayouts);
