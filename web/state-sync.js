/**
 * state-sync.js — Portal-specific wrapper around symbiote-ui StateSync.
 *
 * Adds version-change detection banner and portal URL construction.
 *
 * Usage:
 *   import { stateSync } from './state-sync.js';
 *   stateSync.on('tasks', (tasks) => { ... });
 *   stateSync.on('chats', (chats) => { ... });
 *   stateSync.connect();
 */
import { createStateSync } from 'symbiote-ui/core';
import { followShell, portalCycle } from './services/portal-client.js';

let stopShell;
let shellStatus = 'idle';

const _sync = createStateSync();
/** @type {Set<(status: string) => void>} */
const _statusListeners = new Set();
/** @type {Set<(mismatch: { serverVersion: string, displayVersion: string } | null) => void>} */
const _versionMismatchListeners = new Set();

/**
 * Follows the /ws/state connection: idle, connecting, open or closed. The callback gets the current state at once.
 * @param {(status: string) => void} callback
 * @returns {() => void} unsubscribe
 */
function onStatus(callback) {
  _statusListeners.add(callback);
  callback(portalCycle ? shellStatus : _sync.status);
  return () => _statusListeners.delete(callback);
}

let _initialServerVersion = null;
/** @type {{ serverVersion: string, displayVersion: string } | null} */
let _versionMismatch = null;

/**
 * Subscribe to backend version mismatch notifications.
 * @param {(mismatch: { serverVersion: string, displayVersion: string } | null) => void} callback
 * @returns {() => void} unsubscribe
 */
function onVersionMismatch(callback) {
  _versionMismatchListeners.add(callback);
  callback(_versionMismatch);
  return () => _versionMismatchListeners.delete(callback);
}

/** Check if backend version changed since page load. */
function _checkVersion(serverVersion) {
  if (!serverVersion) return;
  if (!_initialServerVersion) {
    _initialServerVersion = serverVersion;
    return;
  }
  if (_initialServerVersion !== serverVersion) {
    let displayVersion = serverVersion.split('+')[0];
    _versionMismatch = { serverVersion, displayVersion };
    for (let callback of _versionMismatchListeners) callback(_versionMismatch);
  }
}

function connect() {
  if (portalCycle) {
    stopShell ??= followShell(_sync, status => {
      if (status === shellStatus) return;
      shellStatus = status;
      for (let callback of _statusListeners) callback(status);
    });
    return;
  }
  let proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  let url = `${proto}//${location.host}/ws/state`;
  _sync.connect(url, {
    onMessage(msg) {
      if (msg.params?.serverVersion) _checkVersion(msg.params.serverVersion);
    },
    onStatus(status) {
      for (let callback of _statusListeners) callback(status);
    },
  });
}

function disconnect() {
  stopShell?.();
  stopShell = null;
  shellStatus = 'idle';
  _sync.disconnect();
}

const ACTIVITY_KEYS = new Set(['workflowCards', 'workflowBoards', 'workflowRuns']);
let activity;
let readers = 0;
let unsubscribeActivity;

function isActivity(key) {
  return portalCycle && ACTIVITY_KEYS.has(key.split('/')[0]);
}

function subscribe(key, callback) {
  if (!isActivity(key)) return _sync.on(key, callback);
  if (!readers++) {
    activity = createStateSync();
    unsubscribeActivity = followShell(activity, () => {}, 'activity');
  }
  let off = activity.on(key, callback);
  return () => {
    if (!off) return;
    off();
    off = null;
    if (!--readers) {
      unsubscribeActivity();
      activity = null;
    }
  };
}

export const stateSync = {
  on: subscribe,
  get: key => isActivity(key) ? activity?.get(key) : _sync.get(key),
  commit: _sync.commit,
  onStatus,
  onVersionMismatch,
  connect,
  disconnect,
};
export const __stateSyncTest = _sync.__test;
export default stateSync;
