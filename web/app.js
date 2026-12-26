// @ctx .context/web/app.ctx
import './common/base-path.js';
import './shell/AppShell.js';
import { tPortal } from './common/localization.js';
import { registerGlobalParam, getRoute, parseQuery, buildHash, navigate } from 'symbiote-ui/layout';
import { uiAlert } from 'symbiote-ui/ui/helpers';
import { ToastRegion } from 'symbiote-ui/ui/display';
import 'symbiote-ui/themes/CascadeThemeWidget/CascadeThemeWidget.js';
import 'symbiote-ui/ui/notifications';
import { applyPortalProjectTransaction, getPortalProjectRuntime } from './services/portal-runtime.js';
import { getTransactionLayoutRoots } from './services/project-runtime-package.js';
import { followController } from './follow-controller.js';
import './components/FollowRibbon/FollowRibbon.js';
import './components/LiveStatus/LiveStatus.js';
import { ensureNotificationWidget, installBoardNotifier } from './common/board-notifier.js';
import { installGoogleAuthNotice } from './common/google-auth-notice.js';
import { frameOrTimeout } from './common/frame.js';
import { emit, events, settleProjectRegistry } from './explorer-context.js';
import { followRoutes, markSelectionRestored, refreshActiveWorkspace, routeInitialHash, updateTopbarPath } from './workspace-router.js';
import { startInterfaceTheme } from './common/interface-theme-start.js';
import { layoutStorageKey } from './common/layout-key.js';
import { getWorkspaceHost } from './common/interface-host.js';
import './panels/FileTree/FileTree.js';
import './panels/CodeViewer/CodeViewer.js';
import './panels/GitChanges/GitChanges.js';
import './panels/Artifacts/ArtifactsPanel.js';
import './panels/CtxPanel/CtxPanel.js';
import './panels/dep-graph.js';
import './panels/AgentProcessGraph/AgentProcessGraph.js';
import './panels/GraphFlows/GraphFlows.js';
import './panels/HealthPanel/HealthPanel.js';
import './panels/OpsPanel/OpsPanel.js';
import './components/QuickOpen/QuickOpen.js';
import './panels/ActiveContext/ActiveContext.js';

// Dashboard panels
import './panels/ProjectList/ProjectList.js';
import './panels/ActionBoard/ActionBoard.js';
import './panels/SettingsPanel/SettingsPanel.js';
import './panels/RuntimeControl/RuntimeControl.js';
import './panels/LiveOrchestration/LiveOrchestration.js';
import './panels/MonitoringDashboard/MonitoringDashboard.js';
import './panels/AgentChat/AgentChat.js';
import './panels/Marketplace/Marketplace.js';
import './panels/Topology/TopologyPanel.js';
import './panels/ToolExplorer/ToolExplorer.js';
import './panels/ActiveTasks/ActiveTasks.js';
import './panels/PipelineManager/PipelineManager.js';
import './panels/WorkflowBoard/WorkflowBoard.js';
import './panels/WorkflowBoard/WorkflowCardInspector.js';
import './panels/WorkflowExplorer/WorkflowExplorer.js';
import './panels/GroupManager/GroupManager.js';
import './panels/PortalConsole/PortalConsole.js';
import './panels/SkillManager/AgentPortalTree.js';
import './panels/SkillManager/OpenLibraryTree.js';
import './panels/SkillManager/SkillManager.js';
import './panels/SkillManager/SkillMetadata.js';
import './panels/PeerReview/PeerReview.js';
import { readWorkspaceRoute } from './components/ProjectTabs/ProjectTabs.js';
import './components/PgWorkspace/PgWorkspace.js';
import './components/ThemeEditorPanel/ThemeEditorPanel.js';
import './components/ThemeGalleryPanel/ThemeGalleryPanel.js';
import './components/NotificationEditorPanel/NotificationEditorPanel.js';
import { state as dashState, emit as dashEmit } from './dashboard-state.js';
import { setPictureBase } from './components/ThemeGalleryPanel/ThemeGalleryFacts.js';
import { requestGalleryEntry } from './common/theme-gallery-request.js';
import { stateSync } from './state-sync.js';
import { followMonitor, portalCycle } from './services/portal-client.js';
import { instanceList } from './common/instance-list.js';
import { persistLayout, readUiValue, writeStringCache } from './common/ui-state.js';

/** @typedef {import('./components/PgWorkspace/PgWorkspace.js').PgWorkspace} PgWorkspace */

window.alert = (msg) => uiAlert(msg);
const baseUrl = new URL('.', import.meta.url).href;
setPictureBase(baseUrl);

// Panel types and sections are defined in router-registry.js
// They can be extended at runtime by marketplace plugins and MCP servers

let stopMonitor;
function initDashboardWS(e) {
  if (portalCycle) {
    stopMonitor ??= followMonitor(message => {
      let prefix = message.params?.state?.project?.name ?? message.params?.prefix ?? message.prefix;
      let instance = dashState.projects.find(item => item.prefix === prefix) ?? { prefix };
      receiveMonitor(instance, message, JSON.stringify(message));
    });
    return;
  }
  if (!e.length) return;
  const t = 'https:' === location.protocol ? 'wss://' : 'ws://', o = location.host;
  for (const r of e) connectDashboardWS(r, t, o);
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
      dashEmit('chats-updated', { ...emitDetail, hydrated: true });
      if (emitDetail.id) {
        dashEmit('chat-created', { id: emitDetail.id, source: 'monitor' });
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
    let o; try { o = JSON.parse(raw); } catch { return; }
    receiveMonitor(e, o, raw);
  };
  n.onerror = () => {};
  n.onclose = () => {
    const n = dashState.projects.find(t => t.prefix === e.prefix);
    n && (n.connected = false, dashEmit('projects-updated', dashState.projects));
    setTimeout(() => connectDashboardWS(e, t, o, _att + 1), Math.min(500 * Math.pow(2, _att), 3e4));
  };
}

function receiveMonitor(instance, message, raw) {
  let project = dashState.projects.find(item => item.prefix === instance.prefix);
  let params = message.params;
  if (message.method === 'snapshot' && params?.state) {
    let entry = params.state.project;
    if (project && entry) {
      Object.assign(project, {
        projectName: entry.name,
        projectPath: entry.path ?? project.projectPath,
        color: entry.color,
        agents: entry.agents,
        pid: entry.pid,
        connected: true,
      });
      dashEmit('projects-updated', dashState.projects);
    }
    return;
  }
  if (message.method === 'patch' && params) {
    let chatId = chatPatchId(params.value);
    if (params.path === 'chats.created') {
      if (portalCycle) dashEmit('chat-created', { id: chatId, source: 'monitor' });
      else scheduleCreatedChatRefresh({ id: chatId, path: params.path });
    } else if (params.path === 'chats.updated' && chatId) {
      dashEmit('chat-updated', { id: chatId, source: 'monitor' });
    } else if (params.path === 'projects.opened') {
      fetch('/api/projects/history').then(response => response.json()).then(data => {
        dashState.projectHistory = data.projects || [];
        dashState.openProjectIds = data.activeIds || [];
        dashEmit('projects-history-updated');
      }).catch(error => console.error('[Portal] Project history refresh failed', error));
    } else if (project && params.path === 'project.agents') {
      project.agents = params.value;
      dashEmit('projects-updated', dashState.projects);
    }
    return;
  }
  let event = message.method === 'event' ? params : message.type && message;
  if (!event || (!portalCycle && isRepeatedMonitorEvent(raw))) return;
  event._projectPrefix = instance.prefix;
  event._projectName = instance.name || instance.projectName;
  dashState.events.push(event);
  if (dashState.events.length > 1000) dashState.events.shift();
  dashEmit('global-tool-event', event);
}

function applyRuntimeTransaction(projectId, transaction) {
  let project = applyPortalProjectTransaction(projectId, transaction);
  for (let [layoutId, root] of getTransactionLayoutRoots(project, transaction)) {
    let storageKey = layoutStorageKey(projectId, layoutId);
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
  let workspace = /** @type {PgWorkspace | null} */ (getWorkspaceHost()?.querySelector('pg-workspace:not([hidden])'));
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

function openThemeGalleryPanel(event) {
  event.preventDefault?.();
  let target = event.target instanceof Element ? event.target.closest('[data-theme-gallery-entry]') : null;
  requestGalleryEntry(target?.dataset.themeGalleryEntry ?? null);
  let layout = getActiveWorkspaceLayout();
  if (!layout || typeof layout.openPanel !== 'function') return;
  let panelId = layout.openPanel('theme-gallery', {
    reuseExisting: true,
    uiInvoked: true,
    source: 'theme-gallery-entry',
  });
  requestGalleryFullWidth(layout, panelId);
}

function requestGalleryFullWidth(layout, panelId) {
  let started = performance.now();
  let attempt = () => {
    let host = layout.querySelector?.('layout-node[node-type="panel"]:has(pg-theme-gallery-panel)')
      || [...document.querySelectorAll('layout-node[node-type="panel"]')].find((node) => node.querySelector('pg-theme-gallery-panel'));
    if (host) {
      if (!host.hasAttribute('fullscreen')) {
        host.dispatchEvent(new CustomEvent('panel-fullscreen', { bubbles: true, composed: true, detail: { panelId } }));
      }
      return;
    }
    if (performance.now() - started < 2000) frameOrTimeout(attempt);
  };
  frameOrTimeout(attempt);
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
  document.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('[data-theme-gallery-open], [data-theme-gallery-entry]')) openThemeGalleryPanel(event);
  });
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
  registerGlobalParam('project');
  routeInitialHash();

  frameOrTimeout(async () => {
    // Project is global route context; chat is section-scoped and should not leak across menu sections.
    await customElements.whenDefined('pg-workspace');

    // File selection routing
    events.addEventListener('file-selected', /** @param {CustomEvent} e */ e => {
      if (e.detail.fromRoute) return;
      if (e.detail.source === 'canvas') return;
      let filePath = e.detail.path;
      let route = getRoute();
      if (filePath && route.panel === 'explorer') {
        let currentParams = parseQuery(route.query);
        delete currentParams.line;
        if (e.detail.line) currentParams.line = String(e.detail.line);
        history.replaceState(null, '', '#' + buildHash('explorer', filePath, currentParams));
      }
    });

    // The instance list loads beside the boot; pg-live-status shows its failure with Retry.
    instanceList.start((list) => {
      dashState.projects = list.map(t => ({ prefix: t.prefix, ...t, connected: false, agents: 0 }));
      dashEmit('projects-updated', dashState.projects);
      initDashboardWS(dashState.projects);
    });

    // Connect StateGraph sync for reactive task/chat/settings updates
    if (portalCycle) {
      stateSync.on('chats', chats => {
        dashState.chats = Object.values(chats ?? {}).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        dashEmit('chats-updated', { hydrated: true });
      });
    }
    stateSync.connect();

    let uiRes = {};
    try {
      const [histRes, cliRes, chatRes, uiStateRes] = await Promise.all([
        fetch('/api/projects/history').then(r => r.json()),
        fetch('/api/cli/config').then(r => r.json()),
        portalCycle ? null : fetch('/api/chats').then(r => r.json()),
        fetch('/api/ui').then(r => r.json()).catch(() => ({})),
      ]);
      dashState.projectHistory = histRes.projects || [];
      dashState.openProjectIds = histRes.activeIds || [];
      dashState.globalCli = cliRes.global || {};
      if (chatRes) dashState.chats = chatRes.chats || [];
      uiRes = uiStateRes || {};
      dashEmit('projects-history-updated', dashState.projectHistory);
      dashEmit('chats-updated');
      updateTopbarPath();
    } catch {}
    settleProjectRegistry();

    writeStringCache('pg-explorer-layout', null);
    writeStringCache('pg-layout-v2', null);
    writeStringCache('pg-layout-v3', null);

    // Initial sidebar + route setup
    let savedProjectId = readUiValue('ui/activeProjectId', 'pg-active-project-id', null);
    let route = getRoute();
    let globals = parseQuery(route.query);
    let savedSelection = uiRes.activeProjectId || savedProjectId || null;
    if (portalCycle) {
      try {
        let local = sessionStorage.getItem('pg-active-project-id');
        if (local !== null) savedSelection = local || null;
      } catch {
        // With storage disabled the requested hash still selects this window.
      }
    }
    let savedSelectionVisible = (dashState.openProjectIds || []).includes(savedSelection);
    let initialProjectId = globals.project || (savedSelectionVisible ? savedSelection : null);
    markSelectionRestored();

    // Without a requested route, restore the selected tab at its last route, or open the default section.
    followRoutes(() => {
      if (requestedHash && requestedHash !== '#' && requestedHash !== '#default') return;
      if (uiRes.preferences?.monitoringLanding === true) {
        navigate('monitoring-dashboard', '', {});
        return;
      }
      let savedRoute = initialProjectId ? readWorkspaceRoute(initialProjectId, uiRes.workspaces?.[initialProjectId]?.routeHash) : '';
      if (savedRoute) {
        history.replaceState(null, '', savedRoute);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      } else {
        let defaultSection = initialProjectId ? 'explorer' : 'dashboard';
        let params = initialProjectId ? { project: initialProjectId } : {};
        navigate(defaultSection, '', params);
      }
    });
    startInterfaceTheme();
  });
}

function f() { document.querySelector('pg-quick-open') || document.body.appendChild(document.createElement('pg-quick-open')); }
function _initRibbon() { if (!document.querySelector('follow-ribbon')) document.body.appendChild(document.createElement('follow-ribbon')); }
function _initLiveStatus() { if (!document.querySelector('pg-live-status')) document.body.appendChild(document.createElement('pg-live-status')); }
function _initNotifications() {
  // Follow the portal's active interface locale (set on <html lang> by the
  // localization bootstrap) so board notifications narrate in the UI language.
  let locale = document.documentElement?.lang || '';
  ensureNotificationWidget({ storageKey: 'agentPortal.notifications', locale });
  installBoardNotifier();
  installGoogleAuthNotice({
    showToast: options => ToastRegion.show(options),
    t: tPortal,
  });
}

if ('loading' === document.readyState) {
  document.addEventListener('DOMContentLoaded', () => { u(), f(), followController.init(events, emit), _initRibbon(), _initLiveStatus(), _initNotifications(); });
} else {
  u(), f(), followController.init(events, emit), _initRibbon(), _initLiveStatus(), _initNotifications();
}
