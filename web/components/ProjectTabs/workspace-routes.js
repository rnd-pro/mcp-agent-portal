import { persistUiValue, readUiValue } from '../../common/ui-state.js';
import { sectionBelongsToWorkspace } from '../../router-registry.js';

export const GLOBAL_WORKSPACE_ID = 'global';

/**
 * @typedef {object} WorkspaceRoute
 * @property {string} workspaceId a project id or `global`
 * @property {string} section
 */

function routePath(workspaceId) {
  return `ui/workspaces/${workspaceId}/routeHash`;
}

function routeKey(workspaceId) {
  return `pg-workspace-route-${workspaceId}`;
}

function sectionRoutePath(workspaceId, section) {
  return `ui/workspaces/${workspaceId}/sectionRoutes/${section}`;
}

function sectionRouteKey(workspaceId, section) {
  return `pg-workspace-route-${workspaceId}-${section}`;
}

/**
 * @param {string} hash
 * @returns {string} the hash with a leading `#`, or an empty string for no route
 */
export function normalizeRouteHash(hash) {
  if (!hash || hash === '#' || hash === '#default') return '';
  return hash.startsWith('#') ? hash : `#${hash}`;
}

/**
 * @param {string} hash
 * @returns {WorkspaceRoute}
 */
export function parseWorkspaceRoute(hash) {
  let [path, query = ''] = String(hash || '').replace(/^#/, '').split('?');
  return {
    workspaceId: new URLSearchParams(query).get('project') || GLOBAL_WORKSPACE_ID,
    section: path.split('/')[0],
  };
}

/**
 * Whether a route shows one of the workspace's own sections: a global tool always shows on Global.
 * @param {string} workspaceId
 * @param {string} hash
 * @returns {boolean}
 */
export function routeBelongsToWorkspace(workspaceId, hash) {
  let route = parseWorkspaceRoute(hash);
  if (route.workspaceId !== (workspaceId || GLOBAL_WORKSPACE_ID)) return false;
  return sectionBelongsToWorkspace(route.section, route.workspaceId === GLOBAL_WORKSPACE_ID ? null : route.workspaceId);
}

/**
 * @param {string} workspaceId
 * @param {string} path
 * @param {string} key
 * @param {string} [knownRoute]
 * @returns {string}
 */
function readRoute(workspaceId, path, key, knownRoute = '') {
  // Tabs have independent navigation. The shared last route seeds a newly opened window.
  let route;
  try {
    route = globalThis.sessionStorage?.getItem(key);
  } catch {
    // Storage may be disabled. Keep the in-memory route for this window.
  }
  route ??= sentRoutes.get(path)?.route ?? readUiValue(path, key, knownRoute);
  route = normalizeRouteHash(typeof route === 'string' ? route : '');
  return route && routeBelongsToWorkspace(workspaceId, route) ? route : '';
}

/**
 * The route a workspace showed last, if it still belongs to that workspace.
 * @param {string} workspaceId
 * @param {string} [knownRoute] the saved route when the synced UI state is not loaded yet
 * @returns {string}
 */
export function readWorkspaceRoute(workspaceId, knownRoute = '') {
  return readRoute(workspaceId, routePath(workspaceId), routeKey(workspaceId), knownRoute);
}

/**
 * The route a workspace showed last in a section, with its own selection, chat or file.
 * @param {string} workspaceId
 * @param {string} section
 * @returns {string}
 */
export function readSectionRoute(workspaceId, section) {
  let route = readRoute(workspaceId, sectionRoutePath(workspaceId, section), sectionRouteKey(workspaceId, section));
  return parseWorkspaceRoute(route).section === section ? route : '';
}

/**
 * Remembers a route as its workspace's last route and as the last route of its section there.
 * @param {string} hash
 */
export function rememberWorkspaceRoute(hash) {
  let route = normalizeRouteHash(hash);
  if (!route) return;
  let { workspaceId, section } = parseWorkspaceRoute(route);
  if (!routeBelongsToWorkspace(workspaceId, route)) return;
  persistRoute(routePath(workspaceId), route, routeKey(workspaceId));
  persistRoute(sectionRoutePath(workspaceId, section), route, sectionRouteKey(workspaceId, section));
}

/** @type {Map<string, { route: string }>} */
const sentRoutes = new Map();

// Section switches and hash changes can each report the same navigation.
function persistRoute(path, route, key) {
  let sent = sentRoutes.get(path);
  if (sent?.route === route) return;
  try {
    globalThis.sessionStorage?.setItem(key, route);
  } catch {
    // sentRoutes remains the window-local cache.
  }
  sentRoutes.set(path, { route });
  persistUiValue(path, route, key);
}

/**
 * The route to open when a workspace becomes active. Switching directly from one project tab to another keeps the
 * current section where the destination has it, at the destination's own route for that section; otherwise the
 * workspace returns to its last route. Empty when the workspace has no route yet.
 * @param {string} workspaceId
 * @param {string} [fromHash] the route shown before the switch
 * @returns {string}
 */
export function workspaceRouteFor(workspaceId, fromHash = '') {
  let from = parseWorkspaceRoute(fromHash);
  let betweenProjects = from.workspaceId !== GLOBAL_WORKSPACE_ID && workspaceId !== GLOBAL_WORKSPACE_ID;
  if (
    betweenProjects
    && from.workspaceId !== workspaceId
    && routeBelongsToWorkspace(from.workspaceId, fromHash)
    && sectionBelongsToWorkspace(from.section, workspaceId)
  ) {
    return readSectionRoute(workspaceId, from.section) || `#${from.section}?${new URLSearchParams({ project: workspaceId })}`;
  }
  return readWorkspaceRoute(workspaceId);
}
