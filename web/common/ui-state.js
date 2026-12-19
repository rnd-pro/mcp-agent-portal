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
  if (saves.has(path)) {
    let item = saves.get(path);
    return (item.next || item).value;
  }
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

// One writer per preference. The state socket delivers the server commit to every window.
let saves = new Map();
let watchers = new Set();

function reportSaves() {
  let error = [...saves.values()].find(item => item.error)?.error;
  for (let notify of watchers) notify(error);
}

/**
 * @param {Function} notify
 * @returns {() => void}
 */
export function watchUiSaves(notify) {
  watchers.add(notify);
  reportSaves();
  return () => watchers.delete(notify);
}

/** @returns {void} */
export function retryUiSaves() {
  for (let [path, item] of saves) {
    if (item.error) sendUiValue(path, item.value);
  }
}

async function sendUiValue(path, value, keepalive = false, supersedes = false) {
  let current = saves.get(path);
  if (current?.sending) {
    current.next = { value, keepalive };
    return;
  }
  if (!supersedes && JSON.stringify(stateSync.get(path)) === JSON.stringify(value)) {
    if (saves.delete(path)) reportSaves();
    return;
  }
  let item = { value, sending: true, next: null, error: '' };
  saves.set(path, item);
  try {
    let response = await fetch('/api/ui', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, value }),
      keepalive,
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    saves.delete(path);
  } catch (error) {
    item.error = error.message;
    item.sending = false;
  }
  if (item.next && (item.error || JSON.stringify(value) !== JSON.stringify(item.next.value))) {
    sendUiValue(path, item.next.value, item.next.keepalive, true);
  }
  reportSaves();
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

  sendUiValue(path, pending.value, keepalive);
}

function savePendingLayouts() {
  for (let path of [...pendingLayouts.keys()]) saveLayout(path, true);
}

globalThis.addEventListener?.('pagehide', savePendingLayouts);
