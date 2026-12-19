// Operation profiles of the host admission authority for the resource editor: the installation's
// `agentPortal.hostResources.profiles` in agent-portal.json. Agent Pool reads them at every `op run` and
// `op acquire`, so a saved profile applies to the next operation without a restart.
import crypto from 'node:crypto';
import { readConfig, updateConfig } from '../config-store.js';
import {
  BUILT_IN_PROFILES,
  hostResourcesErrors,
  resolveHostResourcesPolicy,
  validHostBudget,
} from '../../../packages/agent-pool-mcp/src/operations/profiles.js';
import { sandboxBackend } from '../../../packages/agent-pool-mcp/src/isolation/sandbox/sandbox-backend.js';

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function savedProfilesOf(hostResources) {
  return isObject(hostResources?.profiles) ? hostResources.profiles : {};
}

/**
 * Save the manual host limit independently of the editor's profile revision.
 * @param {unknown} percent
 * @returns {{ok: true, percent: number}}
 */
export function saveHostBudget(percent) {
  if (!validHostBudget(percent)) throw new Error('Host budget must be a whole number from 0 to 100.');
  return updateConfig((config) => {
    config.agentPortal ??= {};
    config.agentPortal.hostResources ??= {};
    config.agentPortal.hostResources.budgetPercent = percent;
    return {
      ok: true,
      percent,
    };
  });
}

/**
 * @param {Record<string, object>} profiles the saved overrides
 * @returns {string}
 */
export function hostProfilesRevision(profiles) {
  return crypto.createHash('sha256').update(JSON.stringify(profiles ?? {})).digest('hex').slice(0, 16);
}

/**
 * The values each profile's unset fields get from Agent Pool's resolver: a profile saved with no field set
 * resolves to exactly what it inherits (its built-in of the same name, or the base profile for a new name).
 *
 * @param {string[]} names
 * @returns {Record<string, object>}
 */
function inheritedValues(names) {
  return resolveHostResourcesPolicy({
    profiles: Object.fromEntries(names.map(name => [
      name,
      {},
    ])),
  }).profiles;
}

/**
 * The saved overrides, the effective profiles Agent Pool applies, the built-in defaults, the values the
 * unset fields of each profile inherit (a partial profile shows them apart from explicit values) and whether
 * this host's OS sandbox backend works (its cached host probe).
 *
 * @returns {{revision: string, saved: Record<string, object>, effective: Record<string, object>, builtIn: Record<string, object>, inherited: Record<string, object>, sandbox: object}}
 */
export function readHostProfiles() {
  let hostResources = readConfig().agentPortal?.hostResources;
  let saved = savedProfilesOf(hostResources);
  return {
    revision: hostProfilesRevision(saved),
    saved,
    effective: resolveHostResourcesPolicy(hostResources).profiles,
    builtIn: BUILT_IN_PROFILES,
    inherited: inheritedValues([
      ...new Set([
        ...Object.keys(BUILT_IN_PROFILES),
        ...Object.keys(saved),
      ]),
    ]),
    sandbox: sandboxBackend().probe(),
  };
}

/**
 * Save the profile overrides, keeping every other `hostResources` and `agentPortal` setting. An empty set
 * removes the key, so the built-in profiles apply. Refuses a stale edit instead of overwriting a newer one.
 *
 * @param {{profiles?: Record<string, object>, baseRevision?: string}} update
 * @returns {{ok: true, revision: string} | {ok: false, status: number, errors: string[], revision?: string}}
 */
export function saveHostProfiles(update) {
  let profiles = update?.profiles ?? {};
  let errors = isObject(profiles) ? hostResourcesErrors({ profiles }) : ['profiles: must be an object'];
  if (errors.length) {
    return {
      ok: false,
      status: 400,
      errors,
    };
  }
  return updateConfig((config) => {
    let agentPortal = isObject(config.agentPortal) ? config.agentPortal : {};
    let hostResources = isObject(agentPortal.hostResources) ? { ...agentPortal.hostResources } : {};
    let currentRevision = hostProfilesRevision(savedProfilesOf(hostResources));
    if (update.baseRevision && update.baseRevision !== currentRevision) {
      return {
        ok: false,
        status: 409,
        errors: ['The operation profiles changed since they were loaded; reload them and apply the edit again.'],
        revision: currentRevision,
      };
    }
    if (Object.keys(profiles).length) hostResources.profiles = profiles;
    else delete hostResources.profiles;
    let next = { ...agentPortal };
    if (Object.keys(hostResources).length) next.hostResources = hostResources;
    else delete next.hostResources;
    config.agentPortal = next;
    return {
      ok: true,
      revision: hostProfilesRevision(profiles),
    };
  });
}
