/**
 * The running MCP server instances (GET /api/instances) for the dashboard. The list loads beside the boot, so a slow
 * or failed answer never holds up projects, tabs or routing; a failure keeps its text until `retry` loads it again.
 */
import { getJson } from './http.js';

const TIMEOUT_MS = 15000;

/**
 * @typedef {object} InstanceListStatus
 * @property {'idle' | 'loading' | 'loaded' | 'failed'} state
 * @property {unknown} [error] the failure while `state` is 'failed'
 */

/** @type {InstanceListStatus} */
let status = {
  state: 'idle',
};
/** @type {Set<(status: InstanceListStatus) => void>} */
let listeners = new Set();
/** @type {((list: any[]) => void) | null} */
let applyList = null;
/** @type {Promise<void> | null} */
let pending = null;

/**
 * @param {InstanceListStatus} next
 */
function setStatus(next) {
  status = next;
  for (let callback of listeners) callback(status);
}

/** Single-flight: a call while a load is pending returns that load. Never rejects. */
function load() {
  if (pending) return pending;
  setStatus({
    state: 'loading',
  });
  pending = getJson('/api/instances', { timeoutMs: TIMEOUT_MS })
    .then((list) => {
      applyList?.(Array.isArray(list) ? list : []);
      setStatus({
        state: 'loaded',
      });
    })
    .catch((error) => {
      setStatus({
        state: 'failed',
        error,
      });
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

export const instanceList = {
  get status() {
    return status;
  },

  /**
   * Follows the load state. The callback gets the current state at once.
   * @param {(status: InstanceListStatus) => void} callback
   * @returns {() => void} unsubscribe
   */
  onStatus(callback) {
    listeners.add(callback);
    callback(status);
    return () => listeners.delete(callback);
  },

  /**
   * Loads the list and hands every successful answer to `apply`, also the ones `retry` loads later.
   * @param {(list: any[]) => void} apply
   * @returns {Promise<void>}
   */
  start(apply) {
    applyList = apply;
    return load();
  },

  /** @returns {Promise<void>} */
  retry() {
    return load();
  },
};
