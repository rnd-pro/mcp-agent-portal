/**
 * Safe writes of the settings file (agent-portal.json) through the shared safe JSON file
 * (packages/agent-pool-mcp/src/isolation/safe-json-file.js): a structural schema check before every write,
 * the isolation guard on the destination, atomic replace under the settings lock (the lock file every Portal
 * process already uses), private versioned backups, a redacted change history and a two-step rollback.
 * Policy sections keep their own validators (resource-policy/policy-editor.js) before they reach this file.
 */
import { createSafeJsonFile } from '../../../packages/agent-pool-mcp/src/isolation/safe-json-file.js';
import { withFileLockSync } from './file-lock.js';
import { guardPortalPath } from './isolation.js';
import { portalConfigPath } from './portal-paths.js';

export const CONFIG_BACKUPS_KEPT = 20;

const OBJECT_SECTIONS = [
  'mcpServers',
  'globalCli',
  'settings',
  'agentPortal',
  'anthropicGateway',
  'providerModels',
];

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Structural problems of a settings document, or an empty list. Unknown sections are kept as they are.
 * @param {unknown} config
 * @returns {string[]}
 */
export function portalConfigErrors(config) {
  if (!isPlainObject(config)) return ['settings must be a JSON object'];
  let errors = [];
  for (let section of OBJECT_SECTIONS) {
    if (config[section] !== undefined && !isPlainObject(config[section])) errors.push(`${section}: must be an object`);
  }
  if (config.projects !== undefined) {
    if (!Array.isArray(config.projects)) errors.push('projects: must be a list');
    else if (config.projects.some(project => !isPlainObject(project) || typeof project.path !== 'string')) errors.push('projects: every entry needs a path');
  }
  if (config.activeProjectIds !== undefined && (!Array.isArray(config.activeProjectIds) || config.activeProjectIds.some(id => typeof id !== 'string'))) {
    errors.push('activeProjectIds: must be a list of project ids');
  }
  for (let [provider, models] of Object.entries(isPlainObject(config.providerModels) ? config.providerModels : {})) {
    if (!Array.isArray(models) || models.some(model => typeof model !== 'string')) errors.push(`providerModels.${provider}: must be a list of model ids`);
  }
  for (let key of ['teamMemoryRoot', 'skillsRoot']) {
    let value = config.agentPortal?.[key];
    if (value !== undefined && value !== null && typeof value !== 'string') errors.push(`agentPortal.${key}: must be a path or null`);
  }
  return errors;
}

let stores = new Map();

/**
 * The safe settings file for the current settings path (PORTAL_CONFIG_PATH or the shared default).
 * @param {string} [file]
 * @returns {ReturnType<typeof createSafeJsonFile>}
 */
export function portalConfigFile(file = portalConfigPath()) {
  if (!stores.has(file)) {
    stores.set(file, createSafeJsonFile({
      file,
      validate: portalConfigErrors,
      guard: target => guardPortalPath(target),
      withLock: (lockPath, fn) => withFileLockSync(lockPath, fn),
      keep: CONFIG_BACKUPS_KEPT,
    }));
  }
  return stores.get(file);
}

/** Read the explicit desktop settings without exposing file contents in launch errors. */
export function readRequiredPortalConfig() {
  if (!process.env.PORTAL_CONFIG_PATH) throw new Error('Missing desktop configPath.');
  let settings;
  try {
    settings = portalConfigFile().read();
  } catch {
    throw new Error('Cannot read desktop configPath. Check file permissions and JSON syntax.');
  }
  if (!settings.exists || !isPlainObject(settings.value)) {
    throw new Error('Desktop configPath must contain a settings object.');
  }
  return settings.value;
}

/**
 * Replace the settings file: schema check, guard, backup, atomic replace, history.
 * @param {object} config
 */
export function writePortalConfig(config) {
  portalConfigFile().write(config, { reason: 'writeConfig' });
}

/**
 * Read, mutate and write the settings file in one locked step (a missing file starts from the defaults that
 * readConfig reports). A file that does not parse is kept and the change refused.
 * @template T
 * @param {(config: object) => T} mutate
 * @returns {T}
 */
export function updatePortalConfig(mutate) {
  return portalConfigFile().update(mutate, {
    reason: 'updateConfig',
    fallback: () => ({
      mcpServers: {},
      projects: [],
      globalCli: {},
      activeProjectIds: [],
    }),
  });
}

/**
 * Backups and the redacted history of the settings file, newest backup first.
 * @returns {{revision: string|null, backups: object[], history: object[]}}
 */
export function configBackups() {
  let store = portalConfigFile();
  let revision = null;
  try {
    revision = store.read().revision;
  } catch (error) {
    revision = error.details?.revision ?? null;
  }
  return {
    revision,
    backups: store.listBackups(),
    history: store.history().slice(-50),
  };
}

/**
 * @param {string} backupId
 */
export function previewConfigRollback(backupId) {
  return portalConfigFile().previewRollback(backupId);
}

/**
 * @param {string} backupId
 * @param {string} confirmToken from previewConfigRollback
 */
export function confirmConfigRollback(backupId, confirmToken) {
  return portalConfigFile().rollback(backupId, {
    confirmToken,
    reason: 'rollback from the settings history',
  });
}
