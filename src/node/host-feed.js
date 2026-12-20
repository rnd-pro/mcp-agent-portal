import { createRuntimeReader } from './server/api-routes-runtime.js';
import { createPortalWorkspaceLifecycle } from './workspace-lifecycle/runtime.js';
import { providerQuota } from './workflow-board-service.js';

const SAMPLE_MS = 5000;
const TERMINAL = new Set(['done', 'completed', 'failed', 'error', 'cancelled', 'lost']);
const sources = new WeakMap();
const changes = new EventTarget();

/**
 * @param {Record<string, any>} proxy
 * @returns {Record<string, any>|null}
 */
export function currentHostSnapshot(proxy) {
  let entry = sources.get(proxy);
  return entry && Date.now() - entry.updatedAt <= SAMPLE_MS * 2 ? entry.host : null;
}

/** @returns {void} */
export function notifyHostSettings() {
  changes.dispatchEvent(new Event('settings'));
}

function createHostReaders(graph, proxy) {
  let reader = createRuntimeReader({ proxyManager: proxy, projectRoot: proxy.projectRoot });
  let lifecycle = createPortalWorkspaceLifecycle({ stateGraph: graph });
  return {
    host: reader.host,
    runtime: reader.runtime,
    quota: providerQuota,
    workspaces: () => lifecycle.inventory(),
  };
}

function quotaReading(read) {
  try {
    let quota = read();
    if (!quota?.known) return { quota: quota ?? null };
    let now = Date.now();
    let windows = (quota.windows || []).filter(item => item.resetsAt > now);
    if (quota.resetsAt > now) return { quota: { ...quota, windows } };
    if (!windows.length) return { quota: { provider: quota.provider, known: false } };
    return { quota: { provider: quota.provider, known: true, windows } };
  } catch (error) {
    return { quota: null, reason: error.message || String(error) };
  }
}

// Wall clock progression alone is not a changed resource. Only elapsed times in the emitted
// projection are ignored; lease state, quota windows and missing probes remain observable.
function signature(snapshot) {
  let { host, runtime } = snapshot;
  return JSON.stringify({
    ...snapshot,
    host: host && { ...host, sampledAt: null, signals: { ...host.signals, sampledAt: null } },
    runtime: runtime && { ...runtime, server: { ...runtime.server, uptime: null } },
  });
}

/**
 * One subscription owned by the mux's shared host view. Terminal task and approval commits
 * travel via the ordered state feed. Only replacement samples may be coalesced here.
 * @param {{graph: Record<string, any>, proxy: Record<string, any>, params: Record<string, any>, publish: Function, fail: Function, readers?: Record<string, any>|null}} source
 * @returns {() => void}
 */
export function hostFeed({ graph, proxy, params, publish, fail, readers = null }) {
  if (params?.view !== 'host' || Object.keys(params).length !== 1) throw new Error('Invalid host view');
  let read = readers || createHostReaders(graph, proxy);
  let active = true;
  let pending = false;
  let rerun = false;
  let previous = '';
  let state = { host: null, updatedAt: 0 };
  let latest;
  let quota;
  let initialQuota = [];
  sources.set(proxy, state);

  function deliver(reading) {
    let snapshot = { ...latest, quota: reading.quota, errors: { ...latest.errors } };
    if (reading.reason) snapshot.errors.quota = reading.reason;
    let next = signature(snapshot);
    if (next === previous) return;
    publish(snapshot);
    previous = next;
  }

  function observeQuota() {
    let reading = quotaReading(read.quota);
    if (JSON.stringify(reading) === JSON.stringify(quota)) return;
    quota = reading;
    if (latest) deliver(reading);
    else initialQuota.push(reading);
  }

  function taskChanged({ ops }) {
    if (!active) return;
    if (ops.some(op => op.path.startsWith('tasks/') && TERMINAL.has(op.value?.status ?? op.value?.type))) {
      observeQuota();
    }
  }

  async function sample() {
    if (!active) return;
    observeQuota();
    if (pending) {
      rerun = true;
      return;
    }
    pending = true;
    try {
      let keys = Object.keys(read).filter(key => key !== 'quota');
      let results = await Promise.allSettled(keys.map(async key => read[key]()));
      if (!active) return;
      let snapshot = { errors: {} };
      results.forEach((result, index) => {
        let key = keys[index];
        if (result.status === 'fulfilled') snapshot[key] = result.value;
        else {
          snapshot[key] = null;
          snapshot.errors[key] = result.reason?.message || String(result.reason);
        }
      });
      state.host = snapshot.host;
      state.updatedAt = Date.now();
      latest = snapshot;
      if (initialQuota.length) {
        for (let reading of initialQuota.splice(0)) deliver(reading);
      } else deliver(quota);
    } catch (error) {
      if (active) fail(error);
    } finally {
      pending = false;
      if (rerun && active) {
        rerun = false;
        void sample();
      }
    }
  }

  let interval = setInterval(sample, SAMPLE_MS);
  interval.unref?.();
  graph.on('commit', taskChanged);
  changes.addEventListener('settings', sample);
  void sample();
  return () => {
    active = false;
    clearInterval(interval);
    graph.off('commit', taskChanged);
    changes.removeEventListener('settings', sample);
    if (sources.get(proxy) === state) sources.delete(proxy);
  };
}
