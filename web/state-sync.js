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

/** Check if backend version changed since page load. */
function _checkVersion(serverVersion) {
  if (!serverVersion) return;
  if (!_initialServerVersion) {
    _initialServerVersion = serverVersion;
  } else if (_initialServerVersion !== serverVersion) {
    let banner = document.getElementById('version-warning-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'version-warning-banner';
      let displayVersion = serverVersion.split('+')[0];

      let icon = document.createElement('span');
      icon.className = 'material-symbols-outlined';
      icon.textContent = 'warning';
      Object.assign(icon.style, {
        fontSize: '16px',
        verticalAlign: 'middle',
        marginRight: '4px',
      });

      let message = document.createTextNode(` Agent Portal was updated (v${displayVersion}). Please `);
      let link = document.createElement('a');
      link.href = '#';
      link.textContent = 'refresh the page';
      Object.assign(link.style, {
        color: 'white',
        textDecoration: 'underline',
      });
      link.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        location.reload();
      };

      banner.replaceChildren(icon, message, link, document.createTextNode('.'));
      Object.assign(banner.style, {
        position: 'fixed', top: '0', left: '0', width: '100%', background: 'color-mix(in srgb, var(--sn-sys-danger) 92%, var(--sn-sys-surface))', color: 'var(--sn-sys-on-surface)',
        textAlign: 'center', padding: '8px', zIndex: '999999', fontWeight: 'bold', cursor: 'pointer',
        boxShadow: 'var(--sn-shadow-md)'
      });
      banner.onclick = () => location.reload();
      document.body.prepend(banner);
    }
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
  connect,
  disconnect,
};
export const __stateSyncTest = _sync.__test;
export default stateSync;
