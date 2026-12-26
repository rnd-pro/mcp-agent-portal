// Shell routing: the URL hash selects the project workspace and its section. Each pg-workspace owns its sidebar and
// panel layout; this module activates the workspace of the route, switches the project data and keeps the topbar path.
import { getRoute, parseQuery, setRouteRedirect, updateParams } from 'symbiote-ui/layout';
import { tPortal } from './common/localization.js';
import { frameOrTimeout } from './common/frame.js';
import { isAbortError } from './common/http.js';
import { portalCycle } from './services/portal-client.js';
import { stateSync } from './state-sync.js';
import { persistUiValue } from './common/ui-state.js';
import { isGlobalSection } from './router-registry.js';
import { GLOBAL_WORKSPACE_ICON } from './components/ProjectTabs/global-workspace.js';
import { state as dashState, emit as dashEmit } from './dashboard-state.js';
import { api, beginProjectTree, clearProjectTrees, emit, skeletonMatchesProject, state } from './explorer-context.js';
import { getPresentHost, getThemeScope, getThemeTrees, getWorkspaceHost } from './common/interface-host.js';

/** @typedef {import('./components/PgWorkspace/PgWorkspace.js').PgWorkspace} PgWorkspace */

/** @type {string|null|undefined} Current project ID from URL — undefined = never set */
let _currentProjectId = undefined;
let _selectionRestored = false;
/** @type {Map<string|null, string|null>} the open file of each project that was left */
let activeFileByProject = new Map();
/** @type {string|null|undefined} the project whose skeleton request is in flight */
let _skeletonRequestProjectId = undefined;
let skeletonController;
/** @type {string|null} the hash the last route pass handled */
let routedHash = null;

function getWorkspaceId(projectId) {
  return projectId || 'global';
}

function setWorkspaceActive(workspace, active) {
  if (!workspace) return;
  if (workspace.$) {
    if (workspace.$.active === active) return;
    workspace.$.active = active;
    return;
  }
  customElements.whenDefined('pg-workspace').then(() => {
    if (workspace.isConnected && workspace.$ && workspace.$.active !== active) {
      workspace.$.active = active;
    }
  });
}

function ensureWorkspace(projectId) {
  let host = getWorkspaceHost();
  if (!host) return null;
  let workspaceId = getWorkspaceId(projectId);
  let workspace = /** @type {HTMLElement & { defaultTrees?: Record<string, object> | null } | null} */ (host.querySelector(`pg-workspace[data-workspace-id="${workspaceId}"]`));
  if (workspace) return workspace;
  workspace = document.createElement('pg-workspace');
  workspace.dataset.workspaceId = workspaceId;
  workspace.setAttribute('project-id', workspaceId);
  let themeId = getThemeScope();
  if (themeId) {
    workspace.setAttribute('theme-scope', themeId);
    workspace.defaultTrees = getThemeTrees();
  }
  host.appendChild(workspace);
  return workspace;
}

function activateWorkspace(projectId) {
  let host = getWorkspaceHost();
  if (!host) return;
  if (getThemeScope()) {
    for (let workspace of getPresentHost()?.querySelectorAll('pg-workspace') ?? []) {
      setWorkspaceActive(workspace, false);
    }
  }
  let activeWorkspace = ensureWorkspace(projectId);
  for (let workspace of host.querySelectorAll('pg-workspace')) {
    setWorkspaceActive(workspace, workspace === activeWorkspace);
  }
}

/** Activates the workspace of the current route in the host that is current now. */
export function activateRouteWorkspace() {
  let projectId = parseQuery(getRoute().query).project || null;
  activateWorkspace(projectId);
}

export function refreshActiveWorkspace(projectId) {
  let host = getWorkspaceHost();
  let workspaceId = getWorkspaceId(projectId);
  let workspace = /** @type {PgWorkspace | null} */ (host?.querySelector(`pg-workspace[data-workspace-id="${workspaceId}"]`));
  workspace?.refreshCurrentLayout?.();
}

/** The first route runs before the saved selection is read; the project selection persists only after that. */
export function markSelectionRestored() {
  _selectionRestored = true;
}

/**
 * Handle project switch — update sidebar sections and defaults.
 * Called when ?project= param changes in URL.
 */
function handleProjectSwitch(projectId) {
  let skeletonLoadedOrPending = (state.skeleton && state.skeletonProjectId === projectId && skeletonMatchesProject(state.skeleton, projectId))
    || _skeletonRequestProjectId === projectId;
  if (projectId === _currentProjectId && skeletonLoadedOrPending) {
    activateWorkspace(projectId);
    updateTopbarPath();
    return;
  }
  let previousProjectId = _currentProjectId;
  _currentProjectId = projectId;
  // Each project keeps its open file, so its workspace shows the same selection after A -> B -> A.
  if (previousProjectId !== undefined && previousProjectId !== projectId) {
    activeFileByProject.set(previousProjectId, state.activeFile);
    state.activeFile = activeFileByProject.get(projectId) ?? null;
  }

  // Update dashboard state (single source of truth for other panels)
  dashState.activeProjectId = projectId;
  if (_selectionRestored && portalCycle) {
    try {
      sessionStorage.setItem('pg-active-project-id', projectId ?? '');
    } catch {
      // The route is still available in the window's hash.
    }
  } else if (_selectionRestored) {
    persistUiValue('ui/activeProjectId', projectId || null, 'pg-active-project-id');
  }

  // Clear route and memory chat state if either points outside the active project.
  if (projectId) {
    let routeChatId = parseQuery(getRoute().query || '').chat || null;
    let routeChat = routeChatId ? (dashState.chats || []).find(c => c.id === routeChatId) : null;
    let activeChat = dashState.activeChatId
      ? (dashState.chats || []).find(c => c.id === dashState.activeChatId)
      : null;
    let routeChatMismatch = routeChatId && (routeChat ? routeChat.projectId !== projectId : !portalCycle);
    let activeChatMismatch = dashState.activeChatId && (!activeChat || activeChat.projectId !== projectId);

    if (routeChatMismatch || activeChatMismatch) {
      dashState.activeChatId = null;
      if (routeChatId) updateParams({ chat: null });
      dashEmit('active-chat-changed', { id: null });
    }
  }

  loadProjectTree(projectId);
  dashEmit('active-project-changed', { id: projectId });
  activateWorkspace(projectId);
  updateTopbarPath();
}

function loadProjectTree(projectId) {
  skeletonController?.abort();
  beginProjectTree(projectId);
  _skeletonRequestProjectId = projectId;
  let controller = new AbortController();
  skeletonController = controller;
  api('/api/skeleton', { projectId }, { signal: controller.signal }).then(sk => {
    if (skeletonController !== controller || _currentProjectId !== projectId) return;
    if (!skeletonMatchesProject(sk, projectId)) return;
    // A visible graph may have announced its tree with imports since this load began; the compact tree must not replace it.
    let announced = state.skeletonProjectId === (projectId || null) ? state.skeleton : null;
    if (announced && (announced === sk || (announced.I && !sk.I))) return;
    state.skeleton = sk;
    state.skeletonProjectId = projectId || null;
    emit('skeleton-loaded', sk);
  }).catch((error) => {
    if (skeletonController !== controller || _currentProjectId !== projectId || isAbortError(error)) return;
    // A panel mounted later fetches the skeleton itself instead of waiting for this failed request.
    if (!state.skeleton) state.skeletonProjectId = undefined;
    emit('skeleton-failed', { projectId: projectId || null, error });
  }).finally(() => {
    if (skeletonController === controller) {
      skeletonController = null;
      _skeletonRequestProjectId = undefined;
    }
  });
}

// The Global context reads All projects; a project tab shows its path.
export function updateTopbarPath() {
  let pathEl = document.getElementById('active-project-path');
  if (!pathEl) return;
  let iconEl = document.querySelector('.topbar-project-icon');
  if (iconEl) iconEl.textContent = dashState.activeProjectId ? 'folder_open' : GLOBAL_WORKSPACE_ICON;

  let proj = (dashState.projectHistory || []).find(p => p.id === dashState.activeProjectId);
  if (proj && proj.path) {
    pathEl.textContent = formatProjectPathForTopbar(proj.path);
    pathEl.title = proj.path;
  } else {
    pathEl.textContent = dashState.activeProjectId ? tPortal('topbar.workspaceNotSelected') : tPortal('workspace.allProjects');
    pathEl.title = '';
  }
}

function formatProjectPathForTopbar(projectPath) {
  let parts = String(projectPath || '').split('/').filter(Boolean);
  if (parts.length <= 3) return projectPath;
  return `.../${parts.slice(-3).join('/')}`;
}

/**
 * A global tool opens on Home: its route loses the project. The router applies this before it publishes a route, so
 * the hashchange listeners (project tabs, workspaces, panels) route only the Home route.
 * @param {{ panel: string, params: Object<string, string> }} route
 */
function routeGlobalToolsHome({ panel, params }) {
  if (!params.project || !isGlobalSection(panel)) return null;
  let homeParams = { ...params };
  delete homeParams.project;
  return {
    params: homeParams,
  };
}

/**
 * Handle route change — update panel layout.
 * Called on every hashchange.
 */
function handleRoute() {
  routedHash = location.hash;
  let route = getRoute();
  let section = route.panel;
  let subPath = route.subpath;
  let globals = parseQuery(route.query);
  let projectId = globals.project || null;
  handleProjectSwitch(projectId);

  // Explorer file routing; `line` opens the file at that line.
  if (section === 'explorer' && subPath) {
    state.activeFile = subPath;
    let line = Number(globals.line) || null;
    frameOrTimeout(() => {
      emit('file-selected', { path: subPath, line, projectId, fromRoute: true });
    });
  }
}

/** Routes the requested URL at once; initial route mount must not depend on frame scheduling in embedded webviews. */
export function routeInitialHash() {
  setRouteRedirect(routeGlobalToolsHome);
  handleRoute();
}

/**
 * Follows every later hashchange. A route that changed while the project data loaded is routed once more.
 * @param {() => void} restoreRoute opens the saved or default route when none was requested; its hashchange is routed
 */
export function followRoutes(restoreRoute) {
  if (portalCycle) {
    let disconnected = false;
    stateSync.onStatus(status => {
      if (status === 'closed') {
        disconnected = true;
        skeletonController?.abort();
        clearProjectTrees();
      } else if (status === 'open' && disconnected) {
        disconnected = false;
        if (_currentProjectId !== undefined) loadProjectTree(_currentProjectId);
      }
    });
  }
  window.addEventListener('hashchange', handleRoute);
  restoreRoute();
  if (location.hash !== routedHash) handleRoute();
}
