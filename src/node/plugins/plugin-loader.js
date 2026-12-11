// @ctx plugin-loader.ctx
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { tryFileLock } from '../ops/file-lock.js';
import { portalSettingsDir } from '../ops/portal-paths.js';
import { createPluginScope, pluginServices } from './plugin-services.js';

let __dirname = path.dirname(fileURLToPath(import.meta.url));

const STANDBY_RETRY_MS = 30_000;

/** Loads and manages portal plugins (Telegram, Slack, GitHub). */
export class PluginLoader {
  /**
   * @param {object} config - Parsed config containing { plugins: { telegram: {enabled: true}, ... } }
   * @param {object} portalAPI - Provided API for plugins { adapterPool, mcpProxy, broadcast }
   */
  constructor(config = {}, portalAPI = {}) {
    this.config = config.plugins || {};
    this.services = portalAPI.services ?? pluginServices;
    this.portalAPI = {
      ...portalAPI,
      services: this.services,
    };
    this.activePlugins = new Map();
    /** @type {Map<string, ReturnType<typeof createPluginScope>>} */
    this.scopes = new Map();
    /** @type {Map<string, { instance: object, config: object }>} singleton plugins another backend runs */
    this.standbyPlugins = new Map();
    /** @type {Map<string, () => void>} */
    this.leases = new Map();
    this.standbyTimer = null;
    this.failures = [];
    this.verbose = Boolean(config.verbose || portalAPI.verbose);
  }

  /**
   * A plugin that exports `singleton: true` (a watcher: a bot, a poller) runs in only one of the backends
   * sharing this portal config, such as the desktop app and a terminal portal side by side. The holder keeps a
   * lease file until it stops; a waiting backend takes over when the holder's process is gone. The lease lives
   * next to the settings file, not with the state, so backends with separate state dirs (the desktop app) still
   * share it.
   * @param {string} pluginName
   * @returns {boolean} whether this backend holds the lease
   */
  _acquireLease(pluginName) {
    if (this.leases.has(pluginName)) return true;
    let release = tryFileLock(path.join(portalSettingsDir(), 'plugin-leases', `${pluginName}.lock`), {
      staleMs: Infinity,
    });
    if (!release) return false;
    this.leases.set(pluginName, release);
    return true;
  }

  _releaseLease(pluginName) {
    this.leases.get(pluginName)?.();
    this.leases.delete(pluginName);
  }

  async _start(pluginName, instance, pluginConfig) {
    if (instance.singleton === true && !this._acquireLease(pluginName)) {
      this.standbyPlugins.set(pluginName, {
        instance,
        config: pluginConfig,
      });
      this._report('info', `[PluginLoader] "${pluginName}" runs in another backend; standing by`);
      this._scheduleTakeover();
      return;
    }
    let scope = createPluginScope(this.services);
    try {
      await instance.init(this.portalAPI, pluginConfig, scope);
      this.activePlugins.set(pluginName, instance);
      this.scopes.set(pluginName, scope);
    } catch (err) {
      await scope.dispose();
      this._releaseLease(pluginName);
      throw err;
    }
  }

  _scheduleTakeover() {
    if (this.standbyTimer) return;
    this.standbyTimer = setInterval(() => this.takeOverStandby(), STANDBY_RETRY_MS);
    this.standbyTimer.unref?.();
  }

  /** Start the standby singleton plugins whose holder has stopped. */
  async takeOverStandby() {
    for (let [pluginName, { instance, config }] of this.standbyPlugins) {
      if (!this._acquireLease(pluginName)) continue;
      this.standbyPlugins.delete(pluginName);
      try {
        await this._start(pluginName, instance, config);
      } catch (err) {
        this._report('error', `[PluginLoader] Failed to take over plugin "${pluginName}"`, err);
      }
    }
    if (!this.standbyPlugins.size && this.standbyTimer) {
      clearInterval(this.standbyTimer);
      this.standbyTimer = null;
    }
  }

  _report(level, message, err = null) {
    this.failures.push({ level, message, error: err?.message || null });
    if (!this.verbose) return;
    console[level](err ? `${message}: ${err.message}` : message);
  }

  /**
   * Load a bundled plugin module (`src/node/plugins/<name>/index.js`), or null when it is missing or invalid.
   * @param {string} pluginName
   */
  async _load(pluginName) {
    const pluginPath = path.join(__dirname, pluginName, 'index.js');
    if (!fs.existsSync(pluginPath)) {
      this._report('warn', `[PluginLoader] Plugin entry not found for "${pluginName}"`);
      return null;
    }
    const pluginModule = await import(pluginPath);
    const pluginInstance = pluginModule.default || pluginModule;
    if (typeof pluginInstance.init !== 'function') {
      this._report('warn', `[PluginLoader] Plugin "${pluginName}" missing init() export`);
      return null;
    }
    return pluginInstance;
  }

  /** Start every enabled plugin, those that provide services (`provides`) first. */
  async initAll() {
    let loaded = [];
    for (const [pluginName, pluginConfig] of Object.entries(this.config)) {
      if (pluginConfig.enabled === false) continue;
      try {
        let pluginInstance = await this._load(pluginName);
        if (!pluginInstance) continue;
        if (typeof pluginInstance.runsHere === 'function' && !pluginInstance.runsHere(pluginConfig)) {
          this._report('info', `[PluginLoader] "${pluginName}" is configured for another installation; not started`);
          continue;
        }
        loaded.push([pluginName, pluginInstance, pluginConfig]);
      } catch (err) {
        this._report('error', `[PluginLoader] Failed to load plugin "${pluginName}"`, err);
      }
    }
    let providesFirst = (entry) => (entry[1].provides?.length ? 0 : 1);
    loaded.sort((a, b) => providesFirst(a) - providesFirst(b));
    for (let [pluginName, pluginInstance, pluginConfig] of loaded) {
      try {
        await this._start(pluginName, pluginInstance, pluginConfig);
      } catch (err) {
        this._report('error', `[PluginLoader] Failed to load plugin "${pluginName}"`, err);
      }
    }
  }

  async destroyAll() {
    if (this.standbyTimer) clearInterval(this.standbyTimer);
    this.standbyTimer = null;
    this.standbyPlugins.clear();
    for (const [pluginName, instance] of this.activePlugins.entries()) {
      try {
        if (typeof instance.destroy === 'function') {
          await instance.destroy();
        }
      } catch (err) {
        this._report('error', `[PluginLoader] Error destroying plugin "${pluginName}"`, err);
      }
      await this.scopes.get(pluginName)?.dispose();
      this.scopes.delete(pluginName);
      this._releaseLease(pluginName);
    }
    this.activePlugins.clear();
  }

  /**
   * Dispatch an alert to all plugins that implement onAlert().
   * Called by MCPProxyManager on crash, repeated failures, etc.
   * @param {{ type: string, server?: string, message: string, [key: string]: any }} alert
   */
  dispatchAlert(alert) {
    for (let [pluginName, instance] of this.activePlugins) {
      if (typeof instance.onAlert === 'function') {
        try {
          instance.onAlert(alert);
        } catch (err) {
          this._report('error', `[PluginLoader] Alert dispatch error in "${pluginName}"`, err);
        }
      }
    }
  }
}
