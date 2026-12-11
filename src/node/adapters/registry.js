import { createAntigravityAdapter } from './antigravity.js';
import { createClaudeAdapter } from './claude.js';
import { createCodexAdapter } from './codex.js';
import { createKimiAdapter } from './kimi.js';

/**
 * Adapter factories by type. Kept apart from index.js (which starts CLI model discovery on load) so that a
 * plugin can register its adapter without that side effect.
 * @type {Record<string, (config: object) => import('./base.js').AdapterInstance>}
 */
let ADAPTERS = {
  antigravity: createAntigravityAdapter,
  claude: createClaudeAdapter,
  codex: createCodexAdapter,
  kimi: createKimiAdapter,
};
const BUILT_IN_ADAPTERS = new Set(Object.keys(ADAPTERS));

/**
 * Resolve an adapter factory by name.
 * @param {string} type - built-in ('antigravity', 'claude', 'codex', 'kimi') or plugin-registered
 * @returns {Function}
 * @throws {Error} if type is unknown
 */
export function resolveAdapter(type) {
  let factory = Object.hasOwn(ADAPTERS, type) ? ADAPTERS[type] : null;
  if (!factory) {
    throw new Error(`Unknown adapter type "${type}". Valid types: ${Object.keys(ADAPTERS).join(', ')}`);
  }
  return factory;
}

/**
 * Let a plugin provide an adapter type (AdapterPool.acquire, /api/adapter/run, the Telegram plugin's
 * adapterType). Built-in types cannot be replaced.
 * @param {string} type
 * @param {(config: object) => import('./base.js').AdapterInstance} factory
 */
export function registerAdapter(type, factory) {
  if (BUILT_IN_ADAPTERS.has(type)) throw new Error(`Adapter type "${type}" is built in and cannot be replaced`);
  if (typeof factory !== 'function') throw new Error(`Adapter "${type}" needs a factory function`);
  ADAPTERS[type] = factory;
}

/** @param {string} type */
export function unregisterAdapter(type) {
  if (!BUILT_IN_ADAPTERS.has(type)) delete ADAPTERS[type];
}
