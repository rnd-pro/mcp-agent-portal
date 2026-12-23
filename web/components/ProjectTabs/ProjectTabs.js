import { ProjectTabs } from 'symbiote-ui/ui/layout';
import { navigate, getRoute, parseQuery } from 'symbiote-ui/layout';
import { uiPrompt } from 'symbiote-ui/ui/helpers';
import { ToastRegion } from 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/menu';
import { state as dashState, events as dashEvents, emit as dashEmit } from '../../dashboard-state.js';
import { stateSync } from '../../state-sync.js';
import { followWorkspace, portalCycle } from '../../services/portal-client.js';
import { tPortal } from '../../common/localization.js';
import { applyProjectAccent } from '../../common/project-accent.js';
import { projectById } from '../../common/project-name.js';
import { postJson as postJsonStrict } from '../../common/http.js';
import '../../common/async-feedback-locales.js';
import { createTabOperations } from './tab-operations.js';
import { markStaleWhileDisconnected } from '../../common/connection-stale.js';
import { tabBadges } from './project-tab-badges.js';
import { markProjectSeen } from './project-seen.js';
import { GLOBAL_WORKSPACE_ID, rememberWorkspaceRoute, workspaceRouteFor } from './workspace-routes.js';
import { globalTabOptions } from './global-workspace.js';
import './ProjectPicker.js';

export { readWorkspaceRoute } from './workspace-routes.js';

let configured = new WeakSet();
const SUMMARY_REFRESH_MS = 1000;

// Open, hide, pin and reorder: the tab is busy (disabled, strip aria-busy) until the server answers; a failure
// restores the previous tabs and shows the server's text.
let tabOperations = createTabOperations({
  render: () => {
    let strip = document.querySelector('project-tabs');
    if (strip) renderProjectTabs(strip);
  },
  notify: (message) => ToastRegion.show({
    variant: 'error',
    message,
    dismissLabel: tPortal('text.close'),
  }),
});

function updateFavicon(activeColor) {
  let link = /** @type {HTMLLinkElement | null} */ (document.querySelector('link[rel*="icon"]'))
    || document.createElement('link');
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
      disabled: tabOperations.isBusy(id),
      badges: tabBadges(summary[id]),
    });
  }
  if (tabOperations.busy) {
    el.setAttribute('aria-busy', 'true');
  } else {
    el.removeAttribute('aria-busy');
  }

  el.setTabs(tabs, activeId, {
    ...globalTabOptions(),
    addTitle: tPortal('tabs.openFolder'),
    listTitle: tPortal('tabs.list'),
  });
  applyProjectAccent(document.querySelector('.app-topbar'), activeColor);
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
    let opened = await tabOperations.run([id], {
      request: () => postJsonStrict('/api/projects/open', { id }),
      failureKey: 'tabs.openFailed',
    });
    if (!opened) return;
    await fetchHistory();
  }
  activateWorkspaceRoute(id);
}

async function openNewProject(projectPath) {
  rememberCurrentWorkspaceRoute();
  let name = projectPath.split('/').pop() || projectPath;
  /** @type {{ id?: string } | null} */
  let data = null;
  let opened = await tabOperations.run([`path:${projectPath}`], {
    request: async () => {
      data = await postJsonStrict('/api/projects/open', { name, path: projectPath });
    },
    failureKey: 'tabs.openFailed',
  });
  if (!opened || !data?.id) return;
  await fetchHistory();
  activateWorkspaceRoute(data.id);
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

// The tab stays, busy, until the server hid it; a failure keeps it and shows the error.
async function hideProject(id) {
  let hidden = await tabOperations.run([id], {
    request: () => postJsonStrict('/api/projects/close', { id }),
    failureKey: 'tabs.closeFailed',
  });
  if (!hidden) return;
  dashState.openProjectIds = (dashState.openProjectIds || []).filter((item) => item !== id);
  if (getProjectIdFromRoute() === id) activateWorkspaceRoute(GLOBAL_WORKSPACE_ID);
  dashEmit('projects-history-updated', dashState.projectHistory);
}

// The pin shows at once; a failure restores the previous pin.
function setTabPinned(id, pinned) {
  return tabOperations.run([id], {
    apply: () => setProjectPinned(id, pinned),
    rollback: () => setProjectPinned(id, !pinned),
    request: () => postJsonStrict('/api/projects/tab', { id, pinned }),
    failureKey: 'tabs.pinFailed',
  });
}

function setProjectPinned(id, pinned) {
  let project = projectById(id);
  if (!project) return;
  project.tab = {
    ...project.tab,
    pinned,
  };
}

// The new order shows at once; a failure restores the previous order.
function reorderTabs(order) {
  let previous = [...(dashState.openProjectIds || [])];
  return tabOperations.run(order, {
    apply: () => {
      dashState.openProjectIds = order;
    },
    rollback: () => {
      dashState.openProjectIds = previous;
    },
    request: () => postJsonStrict('/api/projects/tabs/order', { ids: order }),
    failureKey: 'tabs.reorderFailed',
  });
}

// Empty text clears the key: the project is then found by its name again.
async function editTeamMemoryKey(id) {
  let key = await uiPrompt(tPortal('tabs.teamMemoryPrompt'), projectById(id)?.teamMemoryKey || '');
  if (key === null) return;
  let warnings = [];
  let saved = await tabOperations.run([id], {
    request: async () => {
      ({ warnings = [] } = await postJsonStrict('/api/projects/update', { id, teamMemoryKey: key }));
    },
    failureKey: 'tabs.teamMemoryFailed',
  });
  if (!saved) return;
  if (warnings.length) {
    ToastRegion.show({
      variant: 'warning',
      message: warnings.map(warning => tPortal(`tabs.teamMemoryWarning.${warning}`, { key: key.trim() })).join(' '),
      dismissLabel: tPortal('text.close'),
    });
  }
  await fetchHistory();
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
      action: () => setTabPinned(detail.id, !detail.pinned),
    },
    {
      label: tPortal('tabs.teamMemory'),
      icon: 'psychology',
      action: () => editTeamMemoryKey(detail.id),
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
    picker.addEventListener('project-picker-select',
      /** @param {CustomEvent} event */ (event) => showProject(event.detail.id));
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

// One command per visit. A card link or a transport reconnect is still the same visit.
let seenProject = null;
function markRouteSeen() {
  let route = getRoute();
  let id = route.panel === 'workflow-board' ? getProjectIdFromRoute() : null;
  if (id === seenProject) return;
  seenProject = id;
  if (!id) return;
  markProjectSeen(id).catch(error => {
    ToastRegion.show({
      variant: 'error',
      message: tPortal('tabs.seenFailed', { error: error.message }),
      dismissLabel: tPortal('text.close'),
    });
  });
}

function followCounts(el) {
  let show = counts => {
    let current = dashState.projectTabSummary || {};
    let changed = new Set([...Object.keys(current), ...Object.keys(counts)]);
    for (let id of changed) {
      if (JSON.stringify(current[id]) === JSON.stringify(counts[id])) changed.delete(id);
    }
    if (!changed.size) return;
    dashState.projectTabSummary = counts;
    for (let item of el.getTabsElements()) {
      let id = item.$?.id;
      if (changed.has(id)) item.set$({ badges: tabBadges(counts[id]) });
    }
    // Public listeners see both the committed badges and the matching board after the frame is applied.
    queueMicrotask(() => {
      if (dashState.projectTabSummary === counts) dashEmit('project-tab-summary-updated', counts);
    });
  };
  followWorkspace({ view: 'workspace' }, snapshot => {
    if (snapshot && el.hasAttribute('stale')) {
      el.removeAttribute('stale');
      el.removeAttribute('title');
      el.removeAttribute('aria-description');
    }
    show(snapshot?.counts || {});
  }, error => {
    show({});
    el.setAttribute('stale', '');
    el.setAttribute('aria-description', error.message);
  });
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
  });
  el.addEventListener('project-tabs-close', /** @param {CustomEvent} event */ (event) => {
    if (event.detail?.id) hideProject(event.detail.id);
  });
  el.addEventListener('project-tabs-reorder', /** @param {CustomEvent} event */ (event) => {
    let order = event.detail?.order;
    if (!Array.isArray(order)) return;
    reorderTabs(order);
  });
  el.addEventListener('project-tabs-menu', /** @param {CustomEvent} event */ (event) => showTabMenu(event.detail));

  dashEvents.addEventListener('projects-history-updated', () => renderProjectTabs(el));
  if (!portalCycle) dashEvents.addEventListener('project-tab-summary-updated', () => renderProjectTabs(el));
  // Both events can describe one navigation. Render once, after the router has selected the new project.
  let syncSelection = () => {
    if (el.$.activeId !== getProjectIdFromRoute()) renderProjectTabs(el);
  };
  dashEvents.addEventListener('active-project-changed', syncSelection);
  window.addEventListener('hashchange', () => {
    rememberCurrentWorkspaceRoute();
    showRouteProject();
    markRouteSeen();
    syncSelection();
  });

  // Tab state changes on the server (MAIN opened a tab, another window hid or pinned one) and board activity.
  let refreshHistory = debounce(fetchHistory, 150);
  stateSync.on('projects', (projects, key, ops) => {
    if (ops?.length && ops.every(op => op.path.endsWith('/tab/seenAt'))) return;
    refreshHistory();
  });
  if (portalCycle) followCounts(el);
  else {
    let refreshSummary = debounce(fetchSummary, SUMMARY_REFRESH_MS);
    for (let key of ['workflowCards', 'workflowRuns', 'workflowBoards', 'projects']) {
      stateSync.on(key, refreshSummary);
    }
    fetchSummary();
  }
  // The badges come from live updates: while they are disconnected the strip says its badges may be out of date.
  markStaleWhileDisconnected(el, () => tPortal('tabs.stale'));

  rememberCurrentWorkspaceRoute();
  markRouteSeen();
  renderProjectTabs(el);
}

// The tab strip is part of the app shell, which renders once: wait for it, then stop watching the document.
customElements.whenDefined('project-tabs').then(() => {
  let tabs = document.querySelector('project-tabs');
  if (tabs) {
    configureProjectTabs(tabs);
    return;
  }
  let observer = new MutationObserver(() => {
    let found = document.querySelector('project-tabs');
    if (!found) return;
    observer.disconnect();
    configureProjectTabs(found);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
});

