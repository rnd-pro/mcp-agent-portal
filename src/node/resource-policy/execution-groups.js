import {
  boundRoleProfiles,
  BUILTIN_GROUP_IDS,
  DEFAULT_GROUP_ROLES,
  getGroup,
  groupProfileEffort,
  groupRoleKey,
  listGroups,
  resolveGroupRole,
} from '../../../packages/agent-pool-mcp/src/tools/groups.js';
import { readPortalConfig } from '../../../packages/agent-pool-mcp/src/runtime/paths.js';

/** @returns {string|null} */
export function activeGroup() {
  return readPortalConfig()?.agentPortal?.activeResourceGroup || null;
}

function bound(group) {
  let roles = group?.roles ?? {};
  return DEFAULT_GROUP_ROLES.every(role => Object.hasOwn(roles, role))
    && Object.values(roles).every(role => boundRoleProfiles(role).length);
}

/**
 * @param {boolean} [includeBindings]
 * @returns {Record<string, any>}
 */
export function hostGroups(includeBindings = false) {
  let groups = listGroups(process.cwd());
  return {
    active: activeGroup(),
    presets: BUILTIN_GROUP_IDS,
    groups: includeBindings ? groups : groups.map(group => ({ name: group.name, ready: bound(group) })),
  };
}

// A logical id in a sheet never authorizes an implicit provider or the runner's default model.
/**
 * @param {string} value
 * @returns {string}
 */
export function trackerGroup(value) {
  let name = value || activeGroup();
  if (!name || name === 'none' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || !bound(getGroup(process.cwd(), name))) {
    throw Object.assign(new Error('Resource group ' + (name || '(host default)') + ' is not configured on this host. Configure an explicit provider and model for each role.'), {
      code: 'TRACKER_GROUP_REQUIRED',
    });
  }
  return name;
}

/**
 * @param {string} name
 * @param {string} [role]
 * @param {string|null} [column]
 * @returns {Array<{provider: string, model: string, reasoningEffort?: string}>}
 */
export function executionOptions(name, role = 'execute', column = null) {
  let catalog = name && getGroup(process.cwd(), name);
  let key = groupRoleKey(catalog, column, role);
  let profiles = boundRoleProfiles(catalog?.roles?.[key]);
  let group = resolveGroupRole(catalog, key);
  return profiles.map(profile => ({
    provider: profile.provider,
    model: profile.model,
    reasoningEffort: groupProfileEffort(profile, group),
  }));
}

// Validate again at admission. The owner may have edited the group since planning.
/**
 * @param {Record<string, any>} choice
 * @param {string} name
 * @param {string|null} [column]
 * @returns {{provider: string, model: string, reasoningEffort?: string, reason: string}}
 */
export function checkedModelChoice(choice, name, column = null) {
  let reason = typeof choice?.reason === 'string' && choice.reason.trim();
  if (!reason) throw new Error('The execute model choice needs a reason.');
  let match = executionOptions(name, 'execute', column).find(option =>
    option.provider === choice.provider && option.model === choice.model
      && (choice.reasoningEffort === undefined || choice.reasoningEffort === option.reasoningEffort));
  if (!match) throw new Error('The execute model and effort must belong to the effective resource group.');
  return { ...match, reason };
}
