import { getJson } from '../common/http.js';
import { createPanelPolling } from '../common/panel-polling.js';
import { tPortal } from '../common/localization.js';
import { fetchWorkflowBoardProjection } from './workflow-board.js';
import { portalCycle, followHost } from './portal-client.js';

const SAMPLE_MS = 5000;
const HISTORY_LIMIT = 60;
const listeners = new Set();
let current = emptySample();
let stopStream = null;
let generation = 0;
let pending = null;
let polling = createPanelPolling([{ everyMs: SAMPLE_MS, run: () => readHost() }]);

function emptySample() {
  return { data: null, error: null, updatedAt: 0, history: [], runtime: null, quota: null, workspaces: null, errors: {} };
}

function reading(signal) {
  return signal?.missing === null && Number.isFinite(signal.value) ? signal.value : null;
}

// Each window owns its reset. Host-wide deltas are supplied by the provider observation path;
// repeated samples, concurrent tasks and overlapping windows are never summed by the UI.
/**
 * @param {Record<string, any>|null} quota
 * @param {number} [now]
 * @returns {Record<string, any>[]}
 */
export function subscriptionWindows(quota, now = Date.now()) {
  if (!quota?.provider || quota.known === false) return [];
  let split = Array.isArray(quota.windows) && quota.windows.length > 0;
  let windows = split ? [...quota.windows] : quota.known ? [quota] : [];
  if (split && quota.status === 'rejected'
    && !windows.some(item => item.window === quota.window && item.resetsAt === quota.resetsAt)) windows.push(quota);
  let reports = new Map();
  for (let item of windows) {
    if (!item?.window || !Number.isFinite(item.resetsAt) || item.resetsAt <= now) continue;
    let measured = Number.isFinite(item.utilization) && item.utilization >= 0 && item.utilization <= 1;
    if (!measured && item.status !== 'rejected') continue;
    let key = JSON.stringify([item.window, item.resetsAt]);
    reports.set(key, {
      provider: quota.provider,
      window: item.window,
      resetsAt: item.resetsAt,
      utilization: measured ? item.utilization : null,
      units: split && Number.isFinite(item.units) && item.units >= 0 ? item.units : null,
      status: item.status ?? (item.window === quota.window && item.resetsAt === quota.resetsAt ? quota.status : null),
    });
  }
  return [...reports.values()];
}

/**
 * Redraw at the next reset even when the stream is quiet or disconnected.
 * Each render supplies the current reading. Clear it on disposal.
 * @param {() => void} render
 * @returns {(quota?: Record<string, any>|null) => void}
 */
export function createQuotaReset(render) {
  let timer;
  let deadline;
  return (quota = null) => {
    let now = Date.now();
    let next = Infinity;
    if (quota?.known) {
      if (quota.resetsAt > now) next = quota.resetsAt;
      for (let item of quota.windows ?? []) {
        if (item.resetsAt > now) next = Math.min(next, item.resetsAt);
      }
    }
    if (next === deadline) return;
    clearTimeout(timer);
    deadline = next;
    if (!Number.isFinite(next)) return;
    // A longer timeout would overflow into an immediate callback in browsers.
    timer = setTimeout(() => {
      deadline = null;
      render();
    }, Math.min(next - now, 2_147_483_647));
  };
}

/**
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<Record<string, any>|null>}
 */
export async function readSubscription({ signal = AbortSignal.timeout(10000) } = {}) {
  let board = await fetchWorkflowBoardProjection({
    view: 'status',
    compact: true,
    includeCards: false,
    includeEvents: false,
    includeRuntime: true,
    eventLimit: 1,
  }, { signal });
  let quota = board?.quota;
  let windows = subscriptionWindows(quota);
  if (!windows.length) return null;
  return quota.windows?.length ? { ...quota, windows } : quota;
}

// Percent of capacity. The load ratio can exceed 100%. An unavailable probe is never a zero.
/**
 * @param {Record<string, any>} snapshot
 * @returns {Record<string, any>}
 */
export function hostPoint(snapshot) {
  let { cpu, memory, gpu } = snapshot.signals;
  let load = reading(cpu?.loadRatio1m);
  let total = reading(memory?.totalMb);
  let available = reading(memory?.availableMb);
  return {
    time: snapshot.sampledAt,
    cpu: load === null ? null : Math.round(100 * load),
    ram: total > 0 && available !== null ? Math.round(100 * (1 - available / total)) : null,
    gpu: reading(gpu?.utilizationPct),
  };
}

function recordHost(data) {
  let point = hostPoint(data);
  let history = current.history;
  let last = history.at(-1)?.time;
  if (last === undefined || point.time > last) {
    // A disconnected monitor must not interpolate a trend across a long gap.
    if (point.time - last > SAMPLE_MS * 3) history = [];
    history = [...history, point].slice(-HISTORY_LIMIT);
  }
  return { ...current, data, error: null, updatedAt: Date.now(), history };
}

function distribute(sample) {
  current = sample;
  for (let listener of listeners) notify(listener);
}

function notify(listener) {
  try {
    listener(current);
  } catch (error) {
    console.error('[Host] Cannot render subscriber', error);
  }
}

function startStream() {
  let id = ++generation;
  function stale(error) {
    if (id !== generation) return;
    let reason = error?.message || String(error);
    distribute({ ...current, error: reason, errors: { runtime: reason, workspaces: reason, quota: reason } });
  }
  stopStream = followHost((snapshot, meta) => {
    if (id !== generation) return;
    if (!snapshot && meta?.clear === false) return stale(tPortal('live.disconnected'));
    if (!snapshot) return distribute(emptySample());
    let { host, errors = {} } = snapshot;
    let next = host?.signals
      ? recordHost(host)
      : { ...current, error: errors.host || 'Missing host signals' };
    for (let key of ['runtime', 'workspaces', 'quota']) {
      if (!errors[key]) next[key] = snapshot[key] ?? null;
    }
    distribute({ ...next, errors, updatedAt: Date.now() });
  }, stale);
}

async function sampleHost() {
  let before = current;
  let sample;
  try {
    let data = await getJson('/api/runtime/host', { timeoutMs: 10000 });
    if (!data?.signals) throw new Error(data?.error || 'Missing host signals');
    sample = recordHost(data);
  } catch (error) {
    sample = { ...current, error: error.message || String(error) };
  }
  // A manual HTTP read is local to the requesting panel and cannot replace a newer stream revision.
  if (portalCycle) return before === current ? sample : current;
  distribute(sample);
  return sample;
}

// Runtime's existing interval and active widgets use the same request, cache and sample history.
/**
 * @param {boolean} [force]
 * @returns {Promise<Record<string, any>>}
 */
export function readHost(force = false) {
  if (portalCycle && !force) return Promise.resolve(current);
  if (pending) return pending;
  if (!force && !current.error && Date.now() - current.updatedAt < SAMPLE_MS * 0.8) return Promise.resolve(current);
  pending = sampleHost().finally(() => { pending = null; });
  return pending;
}

// An edit must see a sample taken after the save, even if a poll was in flight during the edit.
/** @returns {Promise<Record<string, any>>} */
export async function refreshHost() {
  if (pending) await pending;
  return readHost(true);
}

/**
 * @param {Function} listener
 * @returns {() => void}
 */
export function subscribeHost(listener) {
  // Each subscription has its own lifetime, even when two consumers share a callback.
  let reader = sample => listener(sample);
  listeners.add(reader);
  notify(reader);
  if (portalCycle) {
    if (listeners.size === 1) startStream();
  } else {
    polling.connect();
    readHost();
  }
  return () => {
    if (!listeners.delete(reader) || listeners.size) return;
    if (!portalCycle) return polling.disconnect();
    generation++;
    stopStream?.();
    stopStream = null;
    current = emptySample();
  };
}
