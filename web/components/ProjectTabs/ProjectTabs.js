import { ProjectTabs } from 'symbiote-ui/ui/layout';
import { navigate, getRoute, parseQuery } from 'symbiote-ui/layout';
import { uiPrompt } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/menu';
import { state as dashState, events as dashEvents, emit as dashEmit } from '../../dashboard-state.js';
import { stateSync } from '../../state-sync.js';
import { tPortal } from '../../common/localization.js';
import { tabBadges } from './project-tab-badges.js';
import { GLOBAL_WORKSPACE_ID, rememberWorkspaceRoute, workspaceRouteFor } from './workspace-routes.js';
import { globalTabOptions } from './global-workspace.js';
import './ProjectPicker.js';

export { readWorkspaceRoute } from './workspace-routes.js';

let configured = new WeakSet();
const SUMMARY_REFRESH_MS = 1000;

function updateFavicon(activeColor) {
  let link = document.querySelector("link[rel*='icon']") || document.createElement('link');
  link.type = 'image/svg+xml';
  link.rel = 'shortcut icon';
  if (!activeColor) {
    link.href = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="%234c8bf5" /></svg>';
  } else {
    let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="${encodeURIComponent(activeColor)}"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>`;
    link.href = 'data:image/svg+xml,' + svg;
  }
  document.head.appendChild(link);
}

function getProjectIdFromRoute() {
  let route = getRoute();
  let globals = parseQuery(route.query || '');
  return globals.project || null;
}

function rememberCurrentWorkspaceRoute() {
  rememberWorkspaceRoute(location.hash);
}

function activateWorkspaceRoute(workspaceId) {
  let savedRoute = workspaceRouteFor(workspaceId || GLOBAL_WORKSPACE_ID, location.hash);
  if (savedRoute) {
    if (location.hash !== savedRoute) {
      location.hash = savedRoute;
    } else {
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    }
    return;
  }

  if (!workspaceId || workspaceId === GLOBAL_WORKSPACE_ID) {
    navigate('dashboard', '', { project: null });
  } else {
    navigate('explorer', '', { project: workspaceId });
  }
}

function applyActiveProjectAccent(activeColor) {
  let root = document.documentElement;
  if (activeColor) {
    root.style.setProperty('--project-accent', activeColor);
    root.style.setProperty('--sn-composer-send-hover-bg', activeColor);
  } else {
    root.style.removeProperty('--project-accent');
    root.style.removeProperty('--sn-composer-send-hover-bg');
  }
}

function projectById(id) {
  return (dashState.projectHistory || []).find((p) => p.id === id) || null;
}

function renderProjectTabs(el) {
  let openIds = dashState.openProjectIds || [];
  let summary = dashState.projectTabSummary || {};
  let activeId = getProjectIdFromRoute();
  let activeColor = projectById(activeId)?.color || null;
  let tabs = [];

  for (let id of openIds) {
    let proj = projectById(id);
    if (!proj) continue;
    tabs.push({
      id,
      name: proj.name,
      title: proj.path ? tPortal('tabs.tooltip', { name: proj.name, path: proj.path }) : proj.name,
      color: proj.color,
      icon: 'folder',
      closeable: true,
      pinned: Boolean(proj.tab?.pinned),
      badges: tabBadges(summary[id]),
    });
  }

  el.setTabs(tabs, activeId, {
    ...globalTabOptions(),
    addTitle: tPortal('tabs.openFolder'),
    listTitle: tPortal('tabs.list'),
  });
  applyActiveProjectAccent(activeColor);
  updateFavicon(activeColor);
}

async function postJson(url, body) {
  let response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return response.json().catch(() => ({}));
}

async function fetchHistory() {
  try {
    let res = await fetch('/api/projects/history');
    let data = await res.json();
    dashState.projectHistory = data.projects || [];
    dashState.openProjectIds = data.activeIds || [];
    dashEmit('projects-history-updated', dashState.projectHistory);
  } catch (err) {
    console.error('[ProjectTabs] fetch history error:', err);
  }
}

async function fetchSummary() {
  try {
    let res = await fetch('/api/projects/tabs/summary');
    if (!res.ok) return;
    let data = await res.json();
    dashState.projectTabSummary = data.summary || {};
    dashEmit('project-tab-summary-updated', dashState.projectTabSummary);
  } catch (err) {
    console.error('[ProjectTabs] fetch summary error:', err);
  }
}

/**
 * Show a registered project's tab (explicit navigation, the project list) and switch to it.
 * @param {string} id
 */
export async function showProject(id) {
  if (!id) return;
  rememberCurrentWorkspaceRoute();
  if (!(dashState.openProjectIds || []).includes(id)) {
    let data = await postJson('/api/projects/open', { id });
    if (!data.ok) return;
    await fetchHistory();
  }
  activateWorkspaceRoute(id);
}

async function openNewProject(projectPath) {
  rememberCurrentWorkspaceRoute();
  let name = projectPath.split('/').pop() || projectPath;
  let data = await postJson('/api/projects/open', { name, path: projectPath });
  if (data.ok) {
    await fetchHistory();
    activateWorkspaceRoute(data.id);
  }
}

async function showAddDialog() {
  let pathStr = await uiPrompt(tPortal('tabs.enterPath'));
  if (pathStr) await openNewProject(pathStr.trim());
}

/**
 * Open the system folder picker at the projects root; the chosen folder opens as a project tab. Without a
 * native picker (another platform, or a browser on another machine) fall back to a path prompt; registered
 * projects are in the project list.
 */
async function chooseProjectFolder() {
  let response = null;
  try {
    response = await fetch('/api/projects/choose-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  } catch (err) {
    console.error('[ProjectTabs] folder picker error:', err);
  }
  if (response?.status === 409) return;
  if (!response?.ok) {
    await showAddDialog();
    return;
  }
  let data = await response.json();
  if (data.path) await openNewProject(data.path);
}

async function hideProject(id) {
  await postJson('/api/projects/close', { id });
  dashState.openProjectIds = (dashState.openProjectIds || []).filter((item) => item !== id);
  if (getProjectIdFromRoute() === id) activateWorkspaceRoute(GLOBAL_WORKSPACE_ID);
  dashEmit('projects-history-updated', dashState.projectHistory);
}

let tabMenu = null;

function showTabMenu(detail) {
  if (!tabMenu) {
    tabMenu = document.createElement('context-menu');
    document.body.append(tabMenu);
  }
  tabMenu.show(detail.x, detail.y, [
    {
      label: detail.pinned ? tPortal('tabs.unpin') : tPortal('tabs.pin'),
      icon: 'push_pin',
      action: () => postJson('/api/projects/tab', { id: detail.id, pinned: !detail.pinned }),
    },
    {
      label: tPortal('tabs.hide'),
      icon: 'visibility_off',
      disabled: detail.pinned,
      action: () => hideProject(detail.id),
    },
  ]);
}

let picker = null;

function showProjectPicker(anchor) {
  if (!picker) {
    picker = document.createElement('pg-project-picker');
    document.body.append(picker);
    picker.addEventListener('project-picker-select', (event) => showProject(event.detail.id));
    picker.addEventListener('project-picker-add', () => chooseProjectFolder());
  }
  picker.showFor(anchor);
}

function debounce(fn, ms) {
  let timer = null;
  return () => {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
  };
}

// The owner looked at a project's board: its settled results are no longer new.
function markRouteSeen() {
  let route = getRoute();
  let projectId = getProjectIdFromRoute();
  if (route.panel !== 'workflow-board' || !projectId) return;
  postJson('/api/projects/seen', { id: projectId }).catch(() => {});
}

// A link or a typed URL to a hidden project shows its tab again.
function showRouteProject() {
  let projectId = getProjectIdFromRoute();
  if (!projectId || (dashState.openProjectIds || []).includes(projectId) || !projectById(projectId)) return;
  postJson('/api/projects/open', { id: projectId }).then(fetchHistory).catch(() => {});
}

function configureProjectTabs(el) {
  if (!(el instanceof ProjectTabs) || configured.has(el)) return;
  configured.add(el);

  el.addEventListener('project-tabs-home', () => {
    rememberCurrentWorkspaceRoute();
    activateWorkspaceRoute(GLOBAL_WORKSPACE_ID);
  });
  el.addEventListener('project-tabs-add', () => chooseProjectFolder());
  el.addEventListener('project-tabs-list', /** @param {CustomEvent} event */ (event) => showProjectPicker(event.detail?.anchor || el));
  el.addEventListener('project-tabs-select', /** @param {CustomEvent} event */ (event) => {
    let id = event.detail?.id;
    if (!id || id === getProjectIdFromRoute()) return;
    rememberCurrentWorkspaceRoute();
    activateWorkspaceRoute(id);
    renderProjectTabs(el);
  });
  el.addEventListener('project-tabs-close', /** @param {CustomEvent} event */ (event) => {
    if (event.detail?.id) hideProject(event.detail.id);
  });
  el.addEventListener('project-tabs-reorder', /** @param {CustomEvent} event */ (event) => {
    let order = event.detail?.order;
    if (!Array.isArray(order)) return;
    dashState.openProjectIds = order;
    postJson('/api/projects/tabs/order', { ids: order });
  });
  el.addEventListener('project-tabs-menu', /** @param {CustomEvent} event */ (event) => showTabMenu(event.detail));

  dashEvents.addEventListener('projects-history-updated', () => renderProjectTabs(el));
  dashEvents.addEventListener('project-tab-summary-updated', () => renderProjectTabs(el));
  dashEvents.addEventListener('active-project-changed', () => renderProjectTabs(el));
  window.addEventListener('hashchange', () => {
    rememberCurrentWorkspaceRoute();
    showRouteProject();
    markRouteSeen();
    renderProjectTabs(el);
  });

  // Tab state changes on the server (MAIN opened a tab, another window hid or pinned one) and board activity.
  let refreshHistory = debounce(fetchHistory, 150);
  let refreshSummary = debounce(fetchSummary, SUMMARY_REFRESH_MS);
  stateSync.on('projects', refreshHistory);
  for (let key of ['workflowCards', 'workflowRuns']) stateSync.on(key, refreshSummary);
  fetchSummary();

  rememberCurrentWorkspaceRoute();
  markRouteSeen();
  renderProjectTabs(el);
}

function configureAllProjectTabs(root = document) {
  root.querySelectorAll('project-tabs').forEach((el) => configureProjectTabs(el));
}

customElements.whenDefined('project-tabs').then(() => {
  configureAllProjectTabs();
  new MutationObserver((records) => {
    for (let record of records) {
      for (let node of record.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.matches?.('project-tabs')) configureProjectTabs(node);
        configureAllProjectTabs(node);
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
});

