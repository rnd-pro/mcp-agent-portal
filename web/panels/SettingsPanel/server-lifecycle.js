import { uiConfirm } from 'symbiote-ui/ui/helpers';
import { tPortal } from '../../common/localization.js';

const MENU_GROUP = {
  group: 'settings-server',
  groupOrder: 45,
};

const MENU_ACTIONS = [
  ['refresh', 'refresh'],
  ['restart', 'restart_alt'],
  ['stop', 'stop'],
];

/**
 * @param {HTMLElement} el
 * @param {string} message
 * @param {string} [kind]
 */
export function setStatus(el, message, kind = 'muted') {
  el.textContent = message;
  el.dataset.status = kind;
}

/** @param {number} seconds */
export function formatServerDuration(seconds) {
  if (seconds <= 0) return tPortal('settingsNav.now');
  let minutes = Math.floor(seconds / 60);
  let rest = seconds % 60;
  return minutes > 0 ? `${minutes}m ${rest}s` : `${rest}s`;
}

const RESTART_POLL_MS = 2000;
const RESTART_ANSWER_TRIES = 30;

/**
 * Server status and lifecycle of the Settings panel: uptime and auto-shutdown metrics, and the Refresh, Restart and
 * Stop actions, which live in the panel menu (Layout actions) instead of a card of the page.
 */
export class ServerLifecycle {
  /**
   * @param {object} options
   * @param {HTMLElement} options.status line for lifecycle messages
   * @param {HTMLElement} options.uptime
   * @param {HTMLElement} options.shutdown
   * @param {HTMLElement} options.shutdownMetric
   * @param {() => void} options.refresh reloads the backend facts and the settings
   */
  constructor({ status, uptime, shutdown, shutdownMetric, refresh }) {
    this.status = status;
    this.uptime = uptime;
    this.shutdown = shutdown;
    this.shutdownMetric = shutdownMetric;
    this.refresh = refresh;
  }

  /** @returns {object[]} the Server group of the panel menu */
  menuActions() {
    return MENU_ACTIONS.map(([id, icon]) => ({
      id: `settings-server:${id}`,
      label: tPortal(`settingsNav.${id}`),
      title: tPortal(`settingsNav.${id}Title`),
      icon,
      groupLabel: tPortal('settingsNav.serverGroup'),
      ...MENU_GROUP,
    }));
  }

  /**
   * @param {string} actionId
   * @returns {boolean} whether the action was a server action
   */
  runMenuAction(actionId) {
    let [prefix, id] = String(actionId || '').split(':');
    if (prefix !== 'settings-server') return false;
    let commands = {
      refresh: () => this.refresh(),
      restart: () => this.restart(),
      stop: () => this.stop(),
    };
    commands[id]?.();
    return Boolean(commands[id]);
  }

  async fetchStatus() {
    try {
      let response = await fetch('/api/server-status');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      let status = await response.json();
      this.uptime.textContent = formatServerDuration(status.uptime);
      if (status.shutdownAt !== null && status.shutdownAt > 0) {
        this.shutdown.textContent = formatServerDuration(status.shutdownAt);
        this.shutdownMetric.setAttribute('status', 'warning');
      } else {
        let clients = status.agents + status.monitors;
        this.shutdown.textContent = tPortal(
          clients === 1 ? 'text.activeClientCount' : 'text.activeClientsCount',
          { count: clients },
        );
        this.shutdownMetric.setAttribute('status', 'success');
      }
    } catch {
      this.shutdown.textContent = '—';
      this.uptime.textContent = '—';
      this.shutdownMetric.removeAttribute('status');
    }
  }

  async stop() {
    if (!(await uiConfirm(tPortal('text.stopServerConfirm')))) return;
    try {
      let response = await fetch('/api/stop', { method: 'POST' });
      if (!response.ok) {
        let body = await response.json().catch(() => ({}));
        throw new Error(body.error || `HTTP ${response.status}`);
      }
      setStatus(this.status, tPortal('text.serverStopped'), 'error');
    } catch (error) {
      setStatus(this.status, tPortal('text.errorWithMessage', { message: error.message }), 'error');
    }
  }

  /**
   * Follow a restart: the server first lets its tasks reach a checkpoint, then stops, and the new one records the end.
   * @param {string|undefined} restartId absent for a server without a restart record
   * @returns {Promise<{phase: string, reason?: string|null}|null>} null when the server did not come back
   */
  async restartEnd(restartId) {
    let unanswered = 0;
    while (unanswered < RESTART_ANSWER_TRIES) {
      await new Promise(resolve => setTimeout(resolve, RESTART_POLL_MS));
      try {
        let { managedRestart } = await (await fetch('/api/runtime/continuity')).json();
        unanswered = 0;
        if (!restartId) return { phase: 'done' };
        if (managedRestart?.id !== restartId) return null;
        if (['done', 'cancelled', 'failed'].includes(managedRestart.phase)) return managedRestart;
      } catch {
        unanswered++;
        setStatus(this.status, tPortal('text.serverStoppedReconnecting'), 'warning');
      }
    }
    return null;
  }

  async restart() {
    let status = this.status;
    setStatus(status, tPortal('text.restartingServer'), 'warning');
    try {
      let response = await fetch('/api/restart', { method: 'POST' });
      if (!response.ok) {
        let body = await response.json().catch(() => ({}));
        throw new Error(body.error || `HTTP ${response.status}`);
      }
      let { restartId } = await response.json();
      let ended = await this.restartEnd(restartId);
      if (!ended) {
        setStatus(status, tPortal('text.serverRestartFailed'), 'error');
        return;
      }
      if (ended.phase !== 'done') throw new Error(ended.reason);
      setStatus(status, tPortal('text.serverRestarted'), 'success');
      this.refresh();
      setTimeout(() => setStatus(status, '', 'muted'), 3000);
    } catch (error) {
      setStatus(status, tPortal('text.errorWithMessage', { message: error.message }), 'error');
    }
  }
}
