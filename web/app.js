// @ctx .context/web/app.ctx
import "./common/base-path.js";
import "./shell/AppShell.js";
import { tPortal } from "./common/localization.js";
import { registerGlobalParam, updateParams, getRoute, parseQuery, buildHash, navigate } from "symbiote-ui/layout";
import { uiAlert } from "symbiote-ui/ui/helpers";
import { ToastRegion } from "symbiote-ui/ui/display";
import "symbiote-ui/themes/CascadeThemeWidget/CascadeThemeWidget.js";
import "symbiote-ui/ui/notifications";
import { applyPortalProjectTransaction, getPortalProjectRuntime } from "./services/portal-runtime.js";
import { getTransactionLayoutRoots } from "./services/project-runtime-package.js";
import { followController } from "./follow-controller.js";
import "./components/FollowRibbon/FollowRibbon.js";
import "./components/LiveStatus/LiveStatus.js";
import { ensureNotificationWidget, installBoardNotifier } from "./common/board-notifier.js";
import { installGoogleAuthNotice } from "./common/google-auth-notice.js";
import { frameOrTimeout } from "./common/frame.js";
import { mcpCall } from "./common/mcp-call.js";
import { getJson, isAbortError } from "./common/http.js";
import { subscribe as s, onEvent as i } from "./state.js";
import "./panels/FileTree/FileTree.js";
import "./panels/CodeViewer/CodeViewer.js";
import "./panels/GitChanges/GitChanges.js";
import "./panels/CtxPanel/CtxPanel.js";
import "./panels/dep-graph.js";
import "./panels/AgentProcessGraph/AgentProcessGraph.js";
import "./panels/GraphFlows/GraphFlows.js";
import "./panels/HealthPanel/HealthPanel.js";
import "./panels/OpsPanel/OpsPanel.js";
import "./components/QuickOpen/QuickOpen.js";
import "./panels/ActiveContext/ActiveContext.js";

// Dashboard panels
import "./panels/ProjectList/ProjectList.js";
import "./panels/ActionBoard/ActionBoard.js";
import "./panels/SettingsPanel/SettingsPanel.js";
import "./panels/RuntimeControl/RuntimeControl.js";
import "./panels/AgentChat/AgentChat.js";
import "./panels/Marketplace/Marketplace.js";
import "./panels/Topology/TopologyPanel.js";
import "./panels/ToolExplorer/ToolExplorer.js";
import "./panels/ActiveTasks/ActiveTasks.js";
import "./panels/PipelineManager/PipelineManager.js";
import "./panels/WorkflowBoard/WorkflowBoard.js";
import "./panels/WorkflowBoard/WorkflowCardInspector.js";
import "./panels/WorkflowExplorer/WorkflowExplorer.js";
import "./panels/GroupManager/GroupManager.js";
import "./panels/SkillManager/AgentPortalTree.js";
import "./panels/SkillManager/OpenLibraryTree.js";
import "./panels/SkillManager/SkillManager.js";
import "./panels/SkillManager/SkillMetadata.js";
import "./panels/PeerReview/PeerReview.js";
import { readWorkspaceRoute } from "./components/ProjectTabs/ProjectTabs.js";
import { isGlobalSection } from './router-registry.js';
import { GLOBAL_WORKSPACE_ICON } from './components/ProjectTabs/global-workspace.js';
import "./components/PgWorkspace/PgWorkspace.js";
import "./components/ThemeEditorPanel/ThemeEditorPanel.js";
import "./components/NotificationEditorPanel/NotificationEditorPanel.js";
import { state as dashState, emit as dashEmit } from "./dashboard-state.js";
import { stateSync } from "./state-sync.js";
import { persistLayout, persistUiValue, readUiValue, writeStringCache } from "./common/ui-state.js";

export const state = { skeleton: null, skeletonProjectId: null, activeFile: null, ws: null, monitorEvents: [] };
export { formatStats } from "symbiote-ui/display/format-utils";

/** @typedef {import('./components/PgWorkspace/PgWorkspace.js').PgWorkspace} PgWorkspace */

window.alert = (msg) => uiAlert(msg);
export const baseUrl = new URL(".", import.meta.url).href;

function getProjectRoot(projectId = dashState.activeProjectId) {
  let proj = projectId
    ? (dashState.projectHistory || []).find(p => p.id === projectId)
    : null;
  return proj?.path || null;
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

function settleProjectRegistry() {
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
  const urlParams = new URLSearchParams(window.location.search);
  const serverName = urlParams.get('server') || "project-graph";
  let requestProjectId = getApiProjectId(params);
  if (requestProjectId && !getProjectRoot(requestProjectId)) await whenProjectRegistrySettled();
  let projectRoot = resolveProjectPath('.', requestProjectId);

  const map = {
    "/api/skeleton": { name: "get_skeleton", args: p => getProjectScopedPathArgs(p) },
    "/api/file": { name: "compact", args: p => ({ action: "compact_file", ...getProjectScopedPathArgs(p), beautify: true }) },
    "/api/compact-file": { name: "compact", args: p => ({ action: "compact_file", ...getProjectScopedPathArgs(p), beautify: false }) },
    "/api/expand-file": { name: "compact", args: p => ({ action: "expand_file", ...getProjectScopedPathArgs(p), beautify: true }) },
    "/api/raw-file": { name: "compact", args: p => ({ action: "compact_file", ...getProjectScopedPathArgs(p), beautify: false }) },
    "/api/analysis": { name: "analyze", args: p => ({ action: "full_analysis", ...getProjectScopedPathArgs(p) }) },
    "/api/analysis-summary": { name: "analyze", args: p => ({ action: "analysis_summary", ...getProjectScopedPathArgs(p) }) },
    "/api/deps": { name: "navigate", args: p => ({ action: "deps", symbol: p.symbol, path: projectRoot }) },
    "/api/usages": { name: "navigate", args: p => ({ action: "usages", symbol: p.symbol, path: projectRoot }) },
    "/api/expand": { name: "navigate", args: p => ({ action: "expand", symbol: p.symbol, path: projectRoot }) },
    "/api/chain": { name: "navigate", args: p => ({ action: "call_chain", from: p.from, to: p.to, path: projectRoot }) },
    "/api/docs": { name: "docs", args: p => ({ action: "get", path: resolveProjectPath('.', getApiProjectId(p)) || '.', file: p.file || p.path, projectId: getApiProjectId(p) }) }
  };

  const tool = map[endpoint];
  if (tool) return mcpCall(serverName, tool.name, tool.args(params), options);

  params.server = serverName;
  const qs = new URLSearchParams(params).toString();
  return getJson(`${endpoint}${qs ? '?' + qs : ''}`, options);
}

export const events = new EventTarget;
export function emit(e, t = {}) { events.dispatchEvent(new CustomEvent(e, { detail: t })) }

// Panel types and sections are defined in router-registry.js
// They can be extended at runtime by marketplace plugins and MCP servers

async function fetchProjects() {
  const e = await fetch("/api/instances");
  if (!e.ok) {
    throw new Error(`Fetch failed: ${e.status}`);
  }
  return e.json();
}

function initDashboardWS(e) {
  if (!e.length) return;
  const t = "https:" === location.protocol ? "wss://" : "ws://", o = location.host;
  for (const r of e) connectDashboardWS(r, t, o)
}

function chatPatchId(value) {
  return typeof value === 'string' ? value : value?.id || null;
}

let pendingCreatedChatPatch = null;
let createdChatRefreshTimer = null;

function scheduleCreatedChatRefresh(detail = {}) {
  pendingCreatedChatPatch = { ...(pendingCreatedChatPatch || {}), ...detail };
  if (createdChatRefreshTimer) return;
  createdChatRefreshTimer = setTimeout(() => {
    createdChatRefreshTimer = null;
    let emitDetail = pendingCreatedChatPatch || {};
    pendingCreatedChatPatch = null;
    fetch('/api/chats').then(r => r.json()).then(d => {
      dashState.chats = d.chats || [];
      dashEmit("chats-updated", { ...emitDetail, hydrated: true });
      if (emitDetail.id) {
        dashEmit("chat-created", { id: emitDetail.id, source: "monitor" });
      }
    });
  }, 150);
}

// The server broadcasts each monitor event on every instance socket; show it once.
let recentMonitorEvents = new Set();
function isRepeatedMonitorEvent(raw) {
  if (recentMonitorEvents.has(raw)) return true;
  recentMonitorEvents.add(raw);
  if (recentMonitorEvents.size > 200) recentMonitorEvents.delete(recentMonitorEvents.values().next().value);
  return false;
}

function connectDashboardWS(e, t, o, _att = 0) {
  const path = `${String(e.prefix || '').replace(/^\/+/, '')}/ws/monitor`;
  const r = new URL(path, baseUrl);
  r.protocol = t;
  r.host = o;
  const n = new WebSocket(r.href);
  n.onopen = () => {
    _att = 0;
  };
  n.onmessage = t => {
    let raw = t.data;
    let o; try { o = JSON.parse(raw) } catch { return }
    if ("snapshot" === o.method && o.params?.state) {
      const t = o.params.state, r = dashState.projects.find(t => t.prefix === e.prefix);
      return void (r && t.project && (Object.assign(r, { projectName: t.project.name, projectPath: t.project.path, color: t.project.color, agents: t.project.agents, pid: t.project.pid, connected: true }), dashEmit("projects-updated", dashState.projects)))
    }
    if ("patch" === o.method && o.params) {
      if (o.params.path === "chats.created" || o.params.path === "chats.updated") {
        const chatId = chatPatchId(o.params.value);
        if (o.params.path === "chats.created") {
          scheduleCreatedChatRefresh({ id: chatId, path: o.params.path });
        } else if (chatId) {
          dashEmit("chat-updated", { id: chatId, source: "monitor" });
        }
      }
      if (o.params.path === "projects.opened") {
        fetch('/api/projects/history').then(r => r.json()).then(d => { dashState.projectHistory = d.projects || []; dashState.openProjectIds = d.activeIds || []; dashEmit("projects-history-updated"); });
      }
      const t = dashState.projects.find(t => t.prefix === e.prefix);
      return void (t && "project.agents" === o.params.path && (t.agents = o.params.value, dashEmit("projects-updated", dashState.projects)))
    }
    if ("event" === o.method && o.params) {
      if (isRepeatedMonitorEvent(raw)) return;
      const t = o.params;
      t._projectPrefix = e.prefix;
      t._projectName = e.name || e.projectName;
      dashState.events.push(t);
      dashState.events.length > 1e3 && dashState.events.shift();
      return void dashEmit("global-tool-event", t)
    }
    if (o.type && isRepeatedMonitorEvent(raw)) return;
    o.type && (o._projectPrefix = e.prefix, o._projectName = e.name || e.projectName, dashState.events.push(o), dashState.events.length > 1e3 && dashState.events.shift(), dashEmit("global-tool-event", o))
  };
  n.onerror = () => {};
  n.onclose = r => {
    const n = dashState.projects.find(t => t.prefix === e.prefix);
    n && (n.connected = false, dashEmit("projects-updated", dashState.projects));
    setTimeout(() => connectDashboardWS(e, t, o, _att + 1), Math.min(500 * Math.pow(2, _att), 3e4));
  }
}

// ── Workspace Layout Controller ──────────────────────────────────
// Each pg-workspace owns its sidebar and panel-layout, driven by URL hash.
/** @type {string|null|undefined} Current project ID from URL — undefined = never set */
let _currentProjectId = undefined;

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
  let host = document.getElementById('main-layout');
  if (!host) return null;
  let workspaceId = getWorkspaceId(projectId);
  let workspace = /** @type {HTMLElement | null} */ (host.querySelector(`pg-workspace[data-workspace-id="${workspaceId}"]`));
  if (workspace) return workspace;
  workspace = document.createElement('pg-workspace');
  workspace.dataset.workspaceId = workspaceId;
  workspace.setAttribute('project-id', workspaceId);
  host.appendChild(workspace);
  return workspace;
}

function activateWorkspace(projectId) {
  let host = document.getElementById('main-layout');
  if (!host) return;
  let activeWorkspace = ensureWorkspace(projectId);
  for (let workspace of host.querySelectorAll('pg-workspace')) {
    setWorkspaceActive(workspace, workspace === activeWorkspace);
  }
}

function refreshActiveWorkspace(projectId) {
  let host = document.getElementById('main-layout');
  let workspaceId = getWorkspaceId(projectId);
  let workspace = /** @type {PgWorkspace | null} */ (host?.querySelector(`pg-workspace[data-workspace-id="${workspaceId}"]`));
  workspace?.refreshCurrentLayout?.();
}

/**
 * Handle project switch — update sidebar sections and defaults.
 * Called when ?project= param changes in URL.
 */
let _selectionRestored = false;
/** @type {Map<string|null, string|null>} the open file of each project that was left */
let activeFileByProject = new Map();
/** @type {string|null|undefined} the project whose skeleton request is in flight */
let _skeletonRequestProjectId = undefined;

function handleProjectSwitch(projectId) {
  let skeletonLoadedOrPending = (state.skeleton && skeletonMatchesProject(state.skeleton, projectId))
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
  // The first route runs before the saved selection is read; persisting it then would erase that selection.
  if (_selectionRestored) persistUiValue('ui/activeProjectId', projectId || null, 'pg-active-project-id');

  // Clear route and memory chat state if either points outside the active project.
  if (projectId) {
    let routeChatId = parseQuery(getRoute().query || '').chat || null;
    let routeChat = routeChatId ? (dashState.chats || []).find(c => c.id === routeChatId) : null;
    let activeChat = dashState.activeChatId
      ? (dashState.chats || []).find(c => c.id === dashState.activeChatId)
      : null;
    let routeChatMismatch = routeChatId && (!routeChat || routeChat.projectId !== projectId);
    let activeChatMismatch = dashState.activeChatId && (!activeChat || activeChat.projectId !== projectId);

    if (routeChatMismatch || activeChatMismatch) {
      dashState.activeChatId = null;
      if (routeChatId) updateParams({ chat: null });
      dashEmit('active-chat-changed', { id: null });
    }
  }

  dashEmit('active-project-changed', { id: projectId });
  activateWorkspace(projectId);

  // Re-fetch skeleton for the new project context
  // This triggers file-tree and dep-graph to re-render with correct data
  state.skeleton = null;
  state.skeletonProjectId = projectId || null;
  _skeletonRequestProjectId = projectId;
  api('/api/skeleton', { projectId }).then(sk => {
    if (_currentProjectId !== projectId) return;
    if (!skeletonMatchesProject(sk, projectId)) return;
    state.skeleton = sk;
    state.skeletonProjectId = projectId || null;
    emit('skeleton-loaded', sk);
  }).catch((error) => {
    if (_currentProjectId !== projectId || isAbortError(error)) return;
    // A panel mounted later fetches the skeleton itself instead of waiting for this failed request.
    if (!state.skeleton) state.skeletonProjectId = undefined;
    emit('skeleton-failed', { projectId: projectId || null, error });
  }).finally(() => {
    if (_skeletonRequestProjectId === projectId) _skeletonRequestProjectId = undefined;
  });
  
  updateTopbarPath();
}

// The Global context reads All projects; a project tab shows its path.
function updateTopbarPath() {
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
 * Handle route change — update panel layout.
 * Called on every hashchange.
 */
function handleRoute() {
  let route = getRoute();
  let section = route.panel;
  let subPath = route.subpath;

  // Project scope from URL; a global tool opens on Home.
  let globals = parseQuery(route.query);
  let projectId = globals.project || null;
  if (projectId && isGlobalSection(section)) {
    let homeParams = { ...globals };
    delete homeParams.project;
    history.replaceState(null, '', `#${buildHash(section, subPath, homeParams)}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    return;
  }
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

function applyRuntimeTransaction(projectId, transaction) {
  let project = applyPortalProjectTransaction(projectId, transaction);
  for (let [layoutId, root] of getTransactionLayoutRoots(project, transaction)) {
    let storageKey = `pg-layout-v4-${projectId || 'global'}-${layoutId}`;
    persistLayout(storageKey, root);
  }
  let route = getRoute();
  let globals = parseQuery(route.query);
  if ((globals.project || null) === (projectId || null)) {
    refreshActiveWorkspace(projectId);
  }
  document.documentElement.setAttribute('data-project-runtime-updated', transaction.id || 'transaction');
  document.dispatchEvent(new CustomEvent('agent-portal-project-runtime-updated', {
    detail: { projectId, project },
  }));
  return project;
}

function getActiveWorkspaceLayout() {
  let workspace = /** @type {PgWorkspace | null} */ (document.querySelector('pg-workspace:not([hidden])'));
  return workspace?.ref?.layout || workspace?.querySelector?.('panel-layout') || null;
}

function openThemeEditorPanel(event) {
  event.preventDefault?.();
  let layout = getActiveWorkspaceLayout();
  if (!layout || typeof layout.openPanel !== 'function') return;
  layout.openPanel('theme-editor', {
    reuseExisting: true,
    uiInvoked: true,
    source: 'cascade-theme-widget',
  });
}

function openNotificationEditorPanel(event) {
  event.preventDefault?.();
  let layout = getActiveWorkspaceLayout();
  if (!layout || typeof layout.openPanel !== 'function') return;
  layout.openPanel('notification-editor', {
    reuseExisting: true,
    uiInvoked: true,
    source: 'notification-widget',
  });
}

async function u() {
  // The provider tokens come from default-provider.css; the theme widget paints its stored or
  // first-visit state over them, so nothing here may repaint the root after it.
  document.documentElement.dataset.themeScope = 'default-provider';
  document.addEventListener('cascade-theme-open-full', openThemeEditorPanel);
  document.addEventListener('notification-open-full', openNotificationEditorPanel);
  let runtimeApi = {
    getProject: (projectId = null) => getPortalProjectRuntime(projectId).getProject(),
    applyTransaction: applyRuntimeTransaction,
  };
  try {
    window.agentPortalProjectRuntime = runtimeApi;
  } catch {}
  let runtimeHost = /** @type {HTMLElement & { agentPortalProjectRuntime?: PortalProjectRuntimeApi }} */ (document.documentElement);
  runtimeHost.agentPortalProjectRuntime = runtimeApi;
  document.documentElement.setAttribute('data-project-runtime', 'ready');
  document.addEventListener('agent-portal-project-transaction', /** @param {CustomEvent} event */ (event) => {
    let { projectId = null, transaction } = event.detail || {};
    if (transaction) applyRuntimeTransaction(projectId, transaction);
  });

  // The first route mount below opens a default section; the restore decision uses the requested URL.
  let requestedHash = location.hash;
  // Initial route mount must not depend on frame scheduling in embedded webviews.
  registerGlobalParam('project');
  handleRoute();

  frameOrTimeout(async () => {
    // Project is global route context; chat is section-scoped and should not leak across menu sections.
    await customElements.whenDefined('pg-workspace');

    // File selection routing
    events.addEventListener("file-selected", /** @param {CustomEvent} e */ e => {
      if (e.detail.fromRoute) return;
      if (e.detail.source === "canvas") return;
      let filePath = e.detail.path;
      let route = getRoute();
      if (filePath && route.panel === "explorer") {
        let currentParams = parseQuery(route.query);
        delete currentParams.line;
        if (e.detail.line) currentParams.line = String(e.detail.line);
        history.replaceState(null, "", "#" + buildHash('explorer', filePath, currentParams));
      }
    });

    // Initialize Dashboard data
    const list = await fetchProjects().catch((error) => {
      settleProjectRegistry();
      throw error;
    });
    dashState.projects = list.map(t => ({ prefix: t.prefix, ...t, connected: false, agents: 0 }));
    dashEmit("projects-updated", dashState.projects);
    initDashboardWS(dashState.projects);

    // Connect StateGraph sync for reactive task/chat/settings updates
    stateSync.connect();

    let uiRes = {};
    try {
      const [histRes, cliRes, chatRes, uiStateRes] = await Promise.all([
        fetch('/api/projects/history').then(r => r.json()),
        fetch('/api/cli/config').then(r => r.json()),
        fetch('/api/chats').then(r => r.json()),
        fetch('/api/ui').then(r => r.json()).catch(() => ({})),
      ]);
      dashState.projectHistory = histRes.projects || [];
      dashState.openProjectIds = histRes.activeIds || [];
      dashState.globalCli = cliRes.global || {};
      dashState.chats = chatRes.chats || [];
      uiRes = uiStateRes || {};
      dashEmit('projects-history-updated', dashState.projectHistory);
      dashEmit('chats-updated');
      updateTopbarPath();
    } catch {}
    settleProjectRegistry();

    writeStringCache("pg-explorer-layout", null);
    writeStringCache("pg-layout-v2", null);
    writeStringCache("pg-layout-v3", null);

    // Initial sidebar + route setup
    let savedProjectId = readUiValue('ui/activeProjectId', 'pg-active-project-id', null);
    let route = getRoute();
    let globals = parseQuery(route.query);
    let savedSelection = uiRes.activeProjectId || savedProjectId || null;
    let savedSelectionVisible = (dashState.openProjectIds || []).includes(savedSelection);
    let initialProjectId = globals.project || (savedSelectionVisible ? savedSelection : null);
    _selectionRestored = true;

    // Without a requested route, restore the selected tab at its last route, or open the default section.
    if (!requestedHash || requestedHash === '#' || requestedHash === '#default') {
      let savedRoute = initialProjectId ? readWorkspaceRoute(initialProjectId, uiRes.workspaces?.[initialProjectId]?.routeHash) : '';
      if (savedRoute) {
        history.replaceState(null, '', savedRoute);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      } else {
        let defaultSection = initialProjectId ? 'explorer' : 'dashboard';
        let params = initialProjectId ? { project: initialProjectId } : {};
        navigate(defaultSection, '', params);
      }
    }

    // Listen for hash changes — unified route handler
    window.addEventListener('hashchange', () => {
      handleRoute();
    });

    // Initial route — this also calls handleProjectSwitch() to populate sidebar
    handleRoute();
  });

  // Also keep original Explorer websocket events alive conceptually
  s("project", e => { e && (document.title = `${e.name} — Project Graph`, document.getElementById("project-name").textContent = e.name, document.documentElement.style.setProperty("--project-accent", e.color), g(e.agents)) });
  events.addEventListener("skeleton-loaded", /** @param {CustomEvent} e */ e => {
    const t = e.detail; if (!t || !skeletonMatchesProject(t, getActiveRouteProjectId())) return; state.skeleton = t; const n = new Set; for (const e of Object.values(t.n || {})) e.f && n.add(e.f); for (const e of Object.keys(t.X || {})) n.add(e); for (const [e, o] of Object.entries(t.f || {})) for (const t of o) n.add("./" === e ? t : `${e}${t}`); for (const [e, o] of Object.entries(t.a || {})) for (const t of o) n.add("./" === e ? t : `${e}${t}`); const o = document.getElementById("project-files"); o && (o.textContent = `${n.size} files`)
  });
  s("skeleton", e => { if (!e || !skeletonMatchesProject(e, getActiveRouteProjectId())) return; state.skeleton = e; state.skeletonProjectId = getActiveRouteProjectId(); emit("skeleton-loaded", e) });
  s("connected", e => { const t = document.getElementById("status-indicator"); t && (t.className = e ? "status connected" : "status disconnected") });
  i(e => {
    if ("agent_connect" === e.type || "agent_disconnect" === e.type) return g(e.agents), void emit("agent-event", e);
    state.monitorEvents.push(e), state.monitorEvents.length > 500 && state.monitorEvents.shift(), emit("tool-event", e)
  });
  // NOTE: In mcp-agent-portal context, state.js WS connect is disabled.
  // All API calls go through HTTP /api/mcp-call multiplexer.
  // c();
}

function g(e) { let t = document.getElementById("agent-badge"); if (!t) { const e = document.querySelector(".app-topbar"); if (!e) return; t = document.createElement("span"), t.id = "agent-badge", t.className = "agent-badge", e.appendChild(t) } t.textContent = e > 0 ? `● ${e} agent${1 !== e ? "s" : ""}` : "", t.hidden = !(e > 0) }
function f() { document.querySelector("pg-quick-open") || document.body.appendChild(document.createElement("pg-quick-open")) }
function h() { const btn = document.getElementById("follow-btn"); if (!btn) return; let active = false; btn.addEventListener("click", () => { active = !active; if (active) { btn.setAttribute("data-active", ""); btn.classList.add("active"); followController.enable(); location.hash = "follow" } else { btn.removeAttribute("data-active"); btn.classList.remove("active"); const prev = followController.getPreviousHash(); followController.disable(); if (prev && prev !== "#follow") location.hash = prev.replace(/^#/, "") } events.dispatchEvent(new CustomEvent("follow-mode-changed", { detail: { enabled: active } })) }); events.addEventListener("follow-state-changed", /** @param {CustomEvent} e */ e => { const en = e.detail?.enabled; if (en && !active) { active = true; btn.setAttribute("data-active", ""); btn.classList.add("active") } else if (!en && active) { active = false; btn.removeAttribute("data-active"); btn.classList.remove("active") } }); window.addEventListener("hashchange", () => { const sec = (location.hash.replace("#", "").split("?")[0].split("/")[0]) || "explorer"; if (sec === "follow" && !active) { active = true; btn.setAttribute("data-active", ""); btn.classList.add("active"); followController.enable() } else if (sec !== "follow" && active) { active = false; btn.removeAttribute("data-active"); btn.classList.remove("active"); followController.disable() } }) }
function _initRibbon() { if (!document.querySelector("follow-ribbon")) document.body.appendChild(document.createElement("follow-ribbon")) }
function _initLiveStatus() { if (!document.querySelector("pg-live-status")) document.body.appendChild(document.createElement("pg-live-status")) }
function _initNotifications() {
  // Follow the portal's active interface locale (set on <html lang> by the
  // localization bootstrap) so board notifications narrate in the UI language.
  let locale = document.documentElement?.lang || "";
  ensureNotificationWidget({ storageKey: "agentPortal.notifications", locale });
  installBoardNotifier();
  installGoogleAuthNotice({
    showToast: options => ToastRegion.show(options),
    t: tPortal,
  });
}

if ("loading" === document.readyState) {
  document.addEventListener("DOMContentLoaded", () => { u(), f(), followController.init(events, emit), h(), _initRibbon(), _initLiveStatus(), _initNotifications() });
} else {
  u(), f(), followController.init(events, emit), h(), _initRibbon(), _initLiveStatus(), _initNotifications();
}
