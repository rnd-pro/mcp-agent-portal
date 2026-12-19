import { createStateSync } from 'symbiote-ui/core';
import { applyViewOperations, validKey, validView } from '../../src/iso/portal-view.js';
import { postJson } from '../common/http.js';
import { createPortalTransport } from './portal-transport.js';

export const portalCycle = globalThis.document?.querySelector?.('meta[name="portal-cycle"]')?.getAttribute?.('content') === '1';
let transport = createPortalTransport();
const RETURN_LIMIT = 4;
const RETURN_BYTES = 512 * 1024;
const RETURN_MS = 15_000;
const COUNTS_HANDOFF_MS = 16;
let encoder = new TextEncoder();

// Retain only a private copy of an exact wire snapshot. No live reader or reconnect cursor survives cancel.
let boardSnapshots = new Map();
transport.onStatus(status => {
  if (status === 'open') return;
  for (let item of boardSnapshots.values()) clearTimeout(item.timer);
  boardSnapshots.clear();
});

function takeSnapshot(cache, key) {
  let entry = cache.get(key);
  if (!entry) return null;
  clearTimeout(entry.timer);
  cache.delete(key);
  return entry.expires > performance.now() ? entry : null;
}

function saveSnapshot(cache, key, copy) {
  takeSnapshot(cache, key);
  if (cache.size >= RETURN_LIMIT) takeSnapshot(cache, cache.keys().next().value);
  let timer = setTimeout(() => cache.delete(key), RETURN_MS);
  cache.set(key, { ...copy, expires: performance.now() + RETURN_MS, timer });
}

function invoke(fn, ...args) {
  try {
    fn?.(...args);
  } catch (error) {
    console.error('[PortalClient] Subscriber failed', error);
  }
}

/**
 * A private replay baseline is never exposed after invalidation without a fresh authorization.
 * @param {ReturnType<typeof createPortalTransport>} carrier
 * @param {Record<string, any>} params
 * @param {Map<string, any>} [cache] Detached snapshots of boards in this window
 * @returns {{subscribe: Function, getSnapshot: () => Record<string, any>|null}}
 */
export function createViewSource(carrier, params, cache) {
  let store = createStateSync();
  let readers = new Set();
  let stop;
  let current = null;
  let hidden = false;
  let initial = true;
  let key = cache && params.view === 'workspace' && params.board ? JSON.stringify(params) : null;
  let candidate;
  let copy;
  let revision = () => store.epoch ? { epoch: store.epoch, cursor: store.version } : undefined;

  function publish(ops, confirmed = false) {
    current = store.get('view');
    let meta = { ...revision(), initial, ops, validator: copy?.validator, confirmed };
    initial = false;
    for (let reader of [...readers]) invoke(reader.notify, current, meta);
  }

  function invalidate(clear) {
    initial = true;
    hidden = true;
    current = null;
    candidate = null;
    copy = null;
    if (clear) store = createStateSync();
    for (let reader of [...readers]) invoke(reader.notify, null, { initial, ops: [], clear });
  }

  function receive(payload) {
    let { kind, epoch, cursor, base, next, ops, data } = payload;
    if (!validKey(epoch)) return 'gap';
    if (kind === 'snapshot' || kind === 'confirmed') {
      if (kind === 'confirmed') {
        if (!candidate || candidate.expires <= performance.now() || candidate.validator !== payload.validator) return 'gap';
        data = JSON.parse(candidate.text);
      }
      if (!Number.isSafeInteger(cursor) || cursor < 0 || !validView(params.view, data)) return 'gap';
      if (epoch === store.epoch && cursor < store.version) return 'gap';
      copy = null;
      if (key && validKey(payload.validator)) {
        let text = kind === 'confirmed' ? candidate.text : JSON.stringify(data);
        if (text.length <= RETURN_BYTES && encoder.encode(text).length <= RETURN_BYTES) {
          copy = { validator: payload.validator, text };
        }
      }
      candidate = null;
      store.ingest({ method: 'snapshot', params: { epoch, v: cursor, state: { view: data } } });
      initial = true;
      hidden = false;
      publish([], kind === 'confirmed');
      return;
    }
    if (epoch !== store.epoch) return 'gap';
    if (kind === 'caughtUp') {
      if (store.version !== cursor) return 'gap';
      if (hidden) {
        hidden = false;
        publish([]);
      }
      return;
    }
    if (kind !== 'delta' || !validKey(payload.tx) || !Number.isSafeInteger(next)
      || !Number.isSafeInteger(base) || next !== base + 1) return 'gap';
    if (next <= store.version) return;
    if (base !== store.version) return 'gap';
    copy = null;
    let value = applyViewOperations(params.view, store.get('view'), ops);
    let result = store.ingest({ method: 'patch', params: {
      epoch, base, v: next, ops: [{ op: 'set', path: 'view', value }],
    } });
    if (result !== 'applied') return 'gap';
    if (!hidden) publish(ops);
  }

  return {
    getSnapshot: () => current,
    subscribe(notify, onError) {
      let reader = { notify, onError };
      readers.add(reader);
      if (!stop) {
        candidate = key && takeSnapshot(cache, key);
        stop = carrier.subscribe('state', params, {
          receive, invalidate,
          cursor: () => candidate ? { validator: candidate.validator } : revision(),
          error: error => {
            for (let listener of readers) invoke(listener.onError, error);
          },
        });
      } else if (current) {
        invoke(notify, current, { ...revision(), initial: true, ops: [] });
      }
      return () => {
        if (!readers.delete(reader) || readers.size) return;
        if (key && copy && current) saveSnapshot(cache, key, copy);
        stop?.();
        stop = null;
        invalidate(true);
      };
    },
  };
}

let host = createViewSource(transport, { view: 'host' });
/**
 * @param {Function} notify
 * @param {Function} [onError]
 * @returns {() => void}
 */
export function followHost(notify, onError) {
  return host.subscribe(notify, onError);
}

// The tab strip follows the active board's transaction, switching to the small
// counts-only view if there is no visible board. Each board owns its own scope.
let counts = createViewSource(transport, { view: 'workspace' });
let boards = new Map();
let tabs = new Set();
let tabSource = counts;
let countsTimer;

function bindTabs() {
  clearTimeout(countsTimer);
  let next = [...boards.values()].at(-1)?.source ?? counts;
  if (next === tabSource) return;
  tabSource = next;
  for (let reader of tabs) {
    reader.stop();
    reader.stop = next.subscribe(reader.notify, reader.error);
  }
}

/**
 * @param {Record<string, any>} params
 * @param {Function} notify
 * @param {Function} [onError]
 * @returns {() => void}
 */
export function followWorkspace(params, notify, onError) {
  if (!params.board) {
    let reader = { notify, error: onError, stop: tabSource?.subscribe(notify, onError) ?? (() => {}) };
    tabs.add(reader);
    return () => {
      tabs.delete(reader);
      reader.stop();
    };
  }
  let key = JSON.stringify(params);
  let entry = boards.get(key);
  if (!entry) {
    entry = { source: createViewSource(transport, params, boardSnapshots), count: 0 };
    boards.set(key, entry);
  }
  entry.count++;
  bindTabs();
  let stop = entry.source.subscribe(notify, onError);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    stop();
    if (--entry.count === 0) {
      boards.delete(key);
      // Release the old board now. A resumed workspace can take over the badges in the next task.
      if (tabSource === entry.source) {
        for (let reader of tabs) reader.stop();
        tabSource = null;
        countsTimer = setTimeout(bindTabs, COUNTS_HANDOFF_MS);
      }
    }
  };
}

/**
 * @param {ReturnType<typeof createStateSync>} mirror
 * @param {Function} onStatus
 * @param {string} [view]
 * @returns {() => void}
 */
export function followShell(mirror, onStatus, view = 'shell') {
  let off = transport.onStatus(status => {
    if (status !== 'open') onStatus(status);
  });
  let stop = transport.subscribe('state', { view }, {
    receive(frame) {
      let result = mirror.ingest(frame);
      if (result === 'applied' && frame.method === 'snapshot') onStatus('open');
      return result;
    },
    invalidate(clear) {
      if (clear) mirror.ingest({ method: 'snapshot', params: { state: {}, v: 0 } });
      onStatus('closed');
    },
  });
  return () => {
    off();
    stop();
  };
}

let processes = new Map();

/**
 * @param {string} chatId
 * @param {Function} notify
 * @param {Function} [onError]
 * @returns {() => void}
 */
export function followProcess(chatId, notify, onError) {
  let reader = processes.get(chatId);
  if (!reader) {
    reader = { source: createViewSource(transport, { view: 'process', chatId }), refs: 0 };
    processes.set(chatId, reader);
  }
  reader.refs++;
  let stop = reader.source.subscribe(notify, onError);
  return () => {
    if (!stop) return;
    stop();
    stop = null;
    if (--reader.refs === 0) processes.delete(chatId);
  };
}

/**
 * @param {Function} notify
 * @param {Function} [onError]
 * @returns {() => void}
 */
export function followMonitor(notify, onError) {
  return transport.subscribe('notifications', {}, { receive: notify, error: onError });
}

/**
 * @param {string} chatId
 * @param {Function} notify
 * @param {Function} onError
 * @param {Function} onStatus
 * @returns {() => void}
 */
export function followRun(chatId, notify, onError, onStatus) {
  let off = transport.onStatus(onStatus);
  let stop = transport.subscribe('control', { chatId }, { receive: notify, error: onError });
  return () => {
    off();
    stop();
  };
}

/**
 * @param {string} chatId
 * @param {Function} notify
 * @param {Function} onError
 * @param {{selection?: string, limit?: number}} [options]
 * @returns {() => void}
 */
export function followChat(chatId, notify, onError, { selection = undefined, limit = 40 } = {}) {
  let position;
  return transport.subscribe('journal', { chatId, selection, limit }, {
    cursor: () => position,
    invalidate(clear) {
      if (clear) position = null;
    },
    error: onError,
    receive(batch) {
      let { sessionId, control, events, kind } = batch;
      if (!validKey(sessionId) || !Array.isArray(events) || !Number.isSafeInteger(control?.lastJournalSeq)
        || control.sessionId !== sessionId || !['baseline', 'events'].includes(kind)) return 'gap';
      let last = control.lastJournalSeq;
      // Reconnect can also deliver an empty catch-up with a fresh page. Keep that checkpoint.
      if (kind === 'events' && events.length && position?.sessionId === sessionId && last <= position.cursor) return;
      let from = kind === 'baseline' ? last - events.length : position?.cursor;
      if (kind !== 'baseline' && position?.sessionId !== sessionId) return 'gap';
      if (from < 0 || events.some((event, i) => event.seq !== from + i + 1) || from + events.length !== last) return 'gap';
      notify(batch);
      position = { sessionId, cursor: last };
    },
  });
}

/**
 * @param {Record<string, any>} request
 * @returns {Promise<Record<string, any>>}
 */
export function chatCommand(request) {
  return postJson('/api/chats/command', request);
}

/**
 * @param {Record<string, any>} payload
 * @returns {Promise<Record<string, any>>}
 */
export async function runDirect(payload) {
  let url = '/api/adapter/run';
  try {
    return await postJson(url, payload);
  } catch (error) {
    if (error.status) throw error;
    // The journal owns the answer. Never submit the prompt again after losing the response.
    let { chatId, clientRequestId } = payload;
    return postJson(url, { chatId, clientRequestId, lookup: true }, { timeoutMs: 10000 });
  }
}

/**
 * @param {'send'|'cancel'|'restart'} action
 * @param {Record<string, any>} params
 * @returns {Promise<Record<string, any>>}
 */
export async function runCommand(action, params) {
  let requestId = Date.now() + '-' + crypto.randomUUID();
  let command = { action, requestId, params };
  try {
    return await postJson('/api/chats/run', command, { timeoutMs: 60000 });
  } catch (error) {
    if (error.status && error.status < 500) throw error;
    // The server may have accepted the action before we lost the response.
    return postJson('/api/chats/run', { ...command, lookup: true }, { timeoutMs: 10000 });
  }
}
