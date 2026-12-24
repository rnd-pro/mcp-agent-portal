// The Explorer's shared state, event bus and project-scoped Project Graph API. Panels import it instead of the app
// entry, so no panel module depends on app.js.
import { mcpCall } from './common/mcp-call.js';
import { getJson } from './common/http.js';
import { state as dashState, events as dashEvents } from './dashboard-state.js';
import { portalCycle } from './services/portal-client.js';
import { createProjectTreeReader } from './services/project-tree.js';

export const state = {
  skeleton: null,
  skeletonProjectId: null,
  activeFile: null,
};

export const events = new EventTarget();

/**
 * @param {string} type
 * @param {any} [detail]
 */
export function emit(type, detail = {}) {
  events.dispatchEvent(new CustomEvent(type, { detail }));
}

function getProjectRoot(projectId = dashState.activeProjectId) {
  let proj = projectId
    ? (dashState.projectHistory || []).find(p => p.id === projectId)
    : null;
  return proj?.path || null;
}

let trees = createProjectTreeReader(
  id => dashState.openProjectIds.includes(id) ? getProjectRoot(id) : null,
  projectId => {
    if (projectId === undefined || state.skeletonProjectId === projectId) {
      state.skeleton = null;
      state.skeletonProjectId = undefined;
    }
    emit('skeleton-cleared', { projectId });
  },
);

if (portalCycle) dashEvents.addEventListener('projects-history-updated', trees.reconcile);

/**
 * Keep the previous tab's data private until the current window receives its own reply.
 * @param {string | null} projectId
 * @returns {void}
 */
export function beginProjectTree(projectId) {
  trees.cancel();
  state.skeleton = null;
  state.skeletonProjectId = projectId;
  if (portalCycle) emit('skeleton-pending', { projectId });
}

/** @returns {void} */
export function clearProjectTrees() {
  trees.forget();
}

function getApiProjectId(params = {}) {
  return params.projectId || dashState.activeProjectId || null;
}

function getProjectScopedPathArgs(params = {}) {
  let projectId = getApiProjectId(params);
  return {
    path: resolveProjectPath(params.path, projectId),
    projectId,
  };
}

export function resolveProjectPath(p, projectId = dashState.activeProjectId) {
  let projectRoot = null;
  if (projectId) projectRoot = getProjectRoot(projectId);
  if (!p || p === '.') return projectRoot || '.';
  if (p.startsWith('/')) return p;
  if (projectRoot) return projectRoot + '/' + p;
  return p;
}

export function skeletonMatchesProject(skeleton, projectId) {
  let sourceProjectId = skeleton?.publicSource?.projectId || null;
  let project = (dashState.projectHistory || []).find((item) => item.id === projectId);
  let requiresPublicSource = String(project?.path || '').includes('/workspace/public-projects/')
    || (location.pathname.includes('/demos/agent-portal-vr/') && Boolean(projectId));
  if (!sourceProjectId) return !requiresPublicSource;
  return sourceProjectId === (projectId || null);
}

export function getActiveRouteProjectId() {
  let query = String(location.hash || '').split('?')[1] || '';
  let routeProjectId = new URLSearchParams(query).get('project') || null;
  return routeProjectId || dashState.activeProjectId || null;
}

// A deep link opens a project before the project list has loaded. Project tool calls wait for that list, so the
// first graph request already carries the project's root instead of '.'.
let projectRegistrySettled = false;
let projectRegistryWaiters = [];

export function settleProjectRegistry() {
  projectRegistrySettled = true;
  projectRegistryWaiters.splice(0).forEach((resolve) => resolve());
}

export function whenProjectRegistrySettled() {
  if (projectRegistrySettled) return Promise.resolve();
  return new Promise((resolve) => projectRegistryWaiters.push(resolve));
}

/**
 * Project Graph reads by route name. Failures keep the server's or tool's error text (`RequestError`); an abort through
 * `options.signal` rejects with `AbortError`.
 * @param {string} endpoint
 * @param {Object} [params]
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
 */
export async function api(endpoint, params = {}, options = {}) {
  let urlParams = new URLSearchParams(window.location.search);
  let serverName = urlParams.get('server') || 'project-graph';
  let requestProjectId = getApiProjectId(params);
  if (requestProjectId && !getProjectRoot(requestProjectId)) await whenProjectRegistrySettled();
  let projectRoot = resolveProjectPath('.', requestProjectId);
  if (portalCycle && endpoint === '/api/skeleton' && serverName === 'project-graph' && requestProjectId && !params.path) {
    if (requestProjectId !== getActiveRouteProjectId()) throw new DOMException('Project changed', 'AbortError');
    return trees.read(requestProjectId, projectRoot, options.signal, params.imports === true);
  }

  let map = {
    '/api/skeleton': {
      name: 'get_skeleton',
      args: p => ({
        ...getProjectScopedPathArgs(p),
        ...(p.imports === true ? { include: ['imports'] } : {}),
      }),
    },
    '/api/file': { name: 'compact', args: p => ({ action: 'compact_file', ...getProjectScopedPathArgs(p), beautify: true }) },
    '/api/compact-file': { name: 'compact', args: p => ({ action: 'compact_file', ...getProjectScopedPathArgs(p), beautify: false }) },
    '/api/expand-file': { name: 'compact', args: p => ({ action: 'expand_file', ...getProjectScopedPathArgs(p), beautify: true }) },
    '/api/raw-file': { name: 'compact', args: p => ({ action: 'compact_file', ...getProjectScopedPathArgs(p), beautify: false }) },
    '/api/analysis': { name: 'analyze', args: p => ({ action: 'full_analysis', ...getProjectScopedPathArgs(p) }) },
    '/api/analysis-summary': { name: 'analyze', args: p => ({ action: 'analysis_summary', ...getProjectScopedPathArgs(p) }) },
    '/api/deps': { name: 'navigate', args: p => ({ action: 'deps', symbol: p.symbol, path: projectRoot }) },
    '/api/usages': { name: 'navigate', args: p => ({ action: 'usages', symbol: p.symbol, path: projectRoot }) },
    '/api/expand': { name: 'navigate', args: p => ({ action: 'expand', symbol: p.symbol, path: projectRoot }) },
    '/api/chain': { name: 'navigate', args: p => ({ action: 'call_chain', from: p.from, to: p.to, path: projectRoot }) },
    '/api/docs': { name: 'docs', args: p => ({ action: 'get', path: resolveProjectPath('.', getApiProjectId(p)) || '.', file: p.file || p.path, projectId: getApiProjectId(p) }) }
  };

  let tool = map[endpoint];
  if (tool) {
    let answer = await mcpCall(serverName, tool.name, tool.args(params), options);
    if (endpoint === '/api/skeleton' && params.imports === true && answer && !answer.I) answer.I = {};
    return answer;
  }

  params.server = serverName;
  let qs = new URLSearchParams(params).toString();
  return getJson(`${endpoint}${qs ? '?' + qs : ''}`, options);
}
