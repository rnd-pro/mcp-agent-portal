import { Symbiote } from '@symbiotejs/symbiote';
import {
  LayoutTree,
  getRoute,
  navigate,
  parseQuery,
  resumeLayoutSubtree,
  suspendLayoutSubtree,
} from 'symbiote-ui/layout';
import 'symbiote-ui/ui/layout';
import {
  panelTypes,
  getHomeSections,
  getProjectSections,
  getSidebarSections,
  hasSection,
  isGlobalSection,
} from '../../router-registry.js';
import { getPortalRuntimeLayout } from '../../services/portal-runtime.js';
import { layoutMatchesSection } from '../../layout-policy.js';
import { layoutPathForKey, persistLayout, readLayout } from '../../common/ui-state.js';
import { layoutStorageKey } from '../../common/layout-key.js';
import { tPortal } from '../../common/localization.js';
import { applySidebarLabels } from '../../common/chrome-labels.js';
import { applyProjectAccent } from '../../common/project-accent.js';
import { projectById } from '../../common/project-name.js';
import { events as dashEvents } from '../../dashboard-state.js';
import { stateSync } from '../../state-sync.js';
import { parseWorkspaceRoute } from '../ProjectTabs/workspace-routes.js';
import {
  captureScroll,
  persistGlobalCollapsed,
  persistWorkspaceScroll,
  readGlobalCollapsed,
  readWorkspaceScroll,
  restoreScroll,
} from './workspace-view-state.js';
import tpl from './PgWorkspace.tpl.js';
import css from './PgWorkspace.css.js';

const SCROLL_SAVE_DELAY_MS = 300;

/**
 * PgWorkspace — isolated workspace container.
 *
 * Each instance owns its own `<layout-sidebar>` + `<panel-layout>`. The sidebar lists the tab's own tools under
 * the project name (Global: all projects) and the global tools in a group after them; global tools open on the
 * Global tab. The workspace keeps its scroll positions per section across section and tab switches and restarts.
 * Only the **active** workspace reacts to `hashchange`; inactive ones
 * are frozen with `display:none` preserving full DOM state.
 *
 * The global LayoutRouter singleton (ROUTER PubSub) is shared —
 * but only the active workspace's sidebar is subscribed at any time.
 */
export class PgWorkspace extends Symbiote {
  init$ = {
    active: false,
    // Read by the panels of this workspace as `^workspaceProjectId` (web/common/workspace-scope.js); null is Global.
    workspaceProjectId: null,
  };

  /** Saved hash for this workspace (restored on re-activation) */
  lastHash = '';
  lastSection = '';
  _projectId = 'global';
  /** @type {string|null} */
  _themeScope = null;
  /** @type {Record<string, object>|null} */
  defaultTrees = null;
  _wasActive = false;
  _teardown = new AbortController();

  renderCallback() {
    // Read project-id from attribute
    this._projectId = this.getAttribute('project-id') || 'global';
    this._themeScope = this.getAttribute('theme-scope') || null;
    this.$.workspaceProjectId = this._projectId === 'global' ? null : this._projectId;

    // Initial CSS
    this.hidden = true;
    this.style.width = '100%';
    this.style.height = '100%';

    // Register all panel types
    for (const [e, t] of Object.entries(panelTypes)) {
      this.ref.layout.registerPanelType(e, t);
    }
    // Choosing Console in any panel menu opens it along the bottom edge instead of replacing the panel (same as cv).
    this.ref.layout.addEventListener('panel-type-select', (event) => {
      if (event.detail?.type !== 'portal-console') return;
      event.stopImmediatePropagation();
      this.ref.layout.openPanel('portal-console', {
        direction: 'vertical',
        reuseExisting: true,
        source: 'panel-menu',
        uiInvoked: true,
      });
    }, true);

    // Disable automatic ROUTER/panel subscription in sidebar
    this.ref.sidebar.routerSync = false;

    // The first tree is provisional. A cold window must not save it over another window's layout.
    let uiStateLoaded = false;
    this.ref.layout.sub?.('layoutTree', (tree) => {
      if (uiStateLoaded && this._layoutStorageKey && tree) persistLayout(this._layoutStorageKey, tree);
      if (this.$.active) this._scheduleSubPanelSync();
    });

    this.ref.layout.addEventListener('layout-change', () => this._syncSubPanels());

    this.ref.sidebar.addEventListener('panel-close', (event) => {
      let panelId = event.detail?.panelId;
      if (panelId && typeof this.ref.layout.joinPanels === 'function') {
        this.ref.layout.joinPanels(panelId);
      }
    });

    this.ref.sidebar.addEventListener('sidebar-section-select', (event) => {
      event.preventDefault();
      let sectionId = event.detail?.sectionId || event.detail?.id;
      this._navigateSidebarSection(sectionId);
    });

    applySidebarLabels(this.ref.sidebar);
    this.ref.sidebar.addEventListener('sidebar-pinned-toggle', (event) => {
      persistGlobalCollapsed(event.detail?.collapsed);
    });
    let { signal } = this._teardown;
    dashEvents.addEventListener('projects-history-updated', () => this._syncProject(), { signal });
    this._syncProject();

    this.addEventListener('scroll', () => this._scheduleScrollSave(), true);
    // A selection such as an Explorer file replaces the route without a hashchange.
    for (let type of ['click', 'keyup']) {
      this.addEventListener(type, () => setTimeout(() => this._syncLastHash()), true);
    }

    // The server UI state arrives after the first route; it replaces the browser cache once.
    this._stopUiStateSync = stateSync.on('ui', ui => {
      if (!ui || uiStateLoaded) return;
      uiStateLoaded = true;
      let key = this._layoutStorageKey;
      let current = this.ref.layout.$.layoutTree;
      if (key && current) {
        let saved = stateSync.get(layoutPathForKey(key));
        if (layoutMatchesSection(this.lastSection, saved)) {
          if (JSON.stringify(saved) !== JSON.stringify(current)) this.ref.layout.setLayout(structuredClone(saved));
        } else {
          persistLayout(key, current);
        }
      }
      this.ref.sidebar.setPinnedCollapsed(readGlobalCollapsed());
      if (this.$.active) this._restoreScroll();
    });

    // Active state handler — core freeze/unfreeze logic
    this.sub('active', (val) => {
      if (!val) {
        this._cancelScrollRestore?.();
        // The positions were saved while scrolling; leaving the project can already reset its views (the
        // project switch clears the active chat first), so a capture now would overwrite them.
        clearTimeout(this._scrollSaveTimer);
        suspendLayoutSubtree(this, {
          reason: 'workspace-inactive',
          workspaceId: this._projectId,
        });
        this.hidden = true;
        // Preserve the workspace route; do not overwrite it with another tab's hash.
        if (this._wasActive && typeof location !== 'undefined' && this._currentHashBelongsToWorkspace()) {
          this.lastHash = location.hash;
        }
        // The layout stays mounted. Only a section change or explicit refresh replaces it.
        return;
      }

      this.hidden = false;
      resumeLayoutSubtree(this, {
        reason: 'workspace-active',
        workspaceId: this._projectId,
      });

      // Mark as having been active at least once
      let isFirstActivation = !this._wasActive;
      this._wasActive = true;

      this._initSections();

      // A requested route of this workspace wins; otherwise restore the saved hash or open the default.
      if (this._currentHashBelongsToWorkspace()) {
        this.lastHash = location.hash;
        this._syncRouterFromHash();
      } else if (!isFirstActivation && this.lastHash && this.lastHash !== '#') {
        if (location.hash !== this.lastHash) {
          history.replaceState(null, '', this.lastHash);
        }
        this._syncRouterFromHash();
      } else {
        let defaultSection = this._projectId === 'global' ? 'dashboard' : 'explorer';
        if (this._projectId === 'global') {
          navigate(defaultSection);
        } else {
          navigate(defaultSection, '', { project: this._projectId });
        }
      }

      this._syncActiveSection(getRoute().panel);

      this._handleRoute();
      this._restoreScroll();
    });

    // Listen to global ROUTER/panel and ONLY update sidebar if we are active
    this.sub('ROUTER/panel', (panel) => {
      if (!this.$.active) return;
      this._syncActiveSection(panel);
    });

    // Only active workspace listens to hashchange. The section shown so far keeps its scroll before its layout goes.
    window.addEventListener('hashchange', () => {
      if (!this.$.active) return;
      if (!this._currentHashBelongsToWorkspace()) return;
      let previousHash = this.lastHash;
      let sectionChanged = parseWorkspaceRoute(previousHash).section !== parseWorkspaceRoute(location.hash).section;
      if (previousHash && sectionChanged) this._saveScroll(previousHash);
      this.lastHash = location.hash;
      this._handleRoute();
      if (sectionChanged) this._restoreScroll();
    }, { signal });
  }

  disconnectedCallback() {
    clearTimeout(this._subPanelSyncTimer);
    clearTimeout(this._scrollSaveTimer);
    this._cancelScrollRestore?.();
    suspendLayoutSubtree(this, {
      reason: 'workspace-disconnected',
      workspaceId: this._projectId,
    });
    super.disconnectedCallback();
  }

  destroyCallback() {
    this._teardown.abort();
    this._stopUiStateSync?.();
  }

  /** @param {string} panel */
  _syncActiveSection(panel) {
    let sidebar = this.ref.sidebar;
    if (sidebar.$.activeSection !== panel) sidebar.setActiveSection(panel);
  }

  // Refresh saved layout and visibility. The sidebar retains its active section across switches.
  _initSections() {
    let isHome = this._projectId === 'global';
    let { tabSections, globalSections } = getSidebarSections(isHome ? null : this._projectId);
    let withSubPanels = (section) => ({
      ...section,
      subPanels: this._getSubPanelsForSection(section.id),
    });
    this.ref.sidebar.setSections(tabSections.map(withSubPanels));
    // Global tools open on the Global tab; only there do they list their open panels.
    this.ref.sidebar.setPinnedSections(isHome ? globalSections.map(withSubPanels) : globalSections);
    this.ref.sidebar.setPinnedCollapsed(readGlobalCollapsed());
  }

  _syncProject() {
    let project = projectById(this.$.workspaceProjectId);
    let heading = this._projectId === 'global'
      ? tPortal('workspace.allProjects')
      : project?.name || this._projectId;
    this.ref.sidebar.setAttribute('heading', heading);
    applyProjectAccent(this, project?.color);
  }

  /**
   * Force-sync the global ROUTER PubSub context from current location.hash.
   * This ensures sidebar highlight updates after hash restoration.
   */
  _syncRouterFromHash() {
    let raw = location.hash.replace(/^#/, '') || 'default';
    let qIdx = raw.indexOf('?');
    let pathPart = qIdx >= 0 ? raw.substring(0, qIdx) : raw;
    let queryPart = qIdx >= 0 ? raw.substring(qIdx + 1) : '';
    let slashIdx = pathPart.indexOf('/');
    let panel = slashIdx >= 0 ? pathPart.substring(0, slashIdx) : pathPart;
    let subpath = slashIdx >= 0 ? pathPart.substring(slashIdx + 1) : '';
    let globalParams = {};
    let query = parseQuery(queryPart);
    if (query.project) globalParams.project = query.project;

    if (this.$['ROUTER/panel'] !== panel) this.$['ROUTER/panel'] = panel;
    if (this.$['ROUTER/subpath'] !== subpath) this.$['ROUTER/subpath'] = subpath;
    if (this.$['ROUTER/query'] !== queryPart) this.$['ROUTER/query'] = queryPart;
    this.$['ROUTER/globalParams'] = globalParams;
  }

  _navigateSidebarSection(sectionId) {
    if (!sectionId || getRoute().panel === sectionId) return;
    if (this._projectId === 'global') {
      navigate(sectionId);
    } else if (isGlobalSection(sectionId)) {
      navigate(sectionId, '', { project: null });
    } else {
      navigate(sectionId, '', { project: this._projectId });
    }
  }

  _currentHashBelongsToWorkspace() {
    let route = getRoute();
    let sections = this._projectId === 'global'
      ? getHomeSections()
      : getProjectSections();
    if (!sections.some((section) => section.id === route.panel)) return false;
    let projectId = parseQuery(route.query).project || 'global';
    return projectId === this._projectId;
  }

  _syncLastHash() {
    if (this.$.active && this._currentHashBelongsToWorkspace()) this.lastHash = location.hash;
  }

  _scheduleScrollSave() {
    if (!this.$.active) return;
    this._syncLastHash();
    clearTimeout(this._scrollSaveTimer);
    this._scrollSaveTimer = setTimeout(() => this._saveScroll(), SCROLL_SAVE_DELAY_MS);
  }

  /**
   * @param {string} [shownHash] the route the layout shows, when the location already moved on
   */
  _saveScroll(shownHash) {
    clearTimeout(this._scrollSaveTimer);
    let hash = shownHash || (this._currentHashBelongsToWorkspace() ? location.hash : this.lastHash);
    if (!hash) return;
    persistWorkspaceScroll(this._scrollId(), parseWorkspaceRoute(hash).section, {
      hash,
      positions: captureScroll(this.ref.layout),
    });
  }

  // The positions saved for the route the workspace shows again, kept while its content loads.
  _restoreScroll() {
    let saved = readWorkspaceScroll(this._scrollId(), parseWorkspaceRoute(location.hash).section);
    if (!saved || saved.hash !== location.hash || !saved.positions.length) return;
    this._cancelScrollRestore?.();
    this._cancelScrollRestore = restoreScroll(this.ref.layout, saved.positions);
  }

  refreshCurrentLayout() {
    this.lastSection = '';
    this._handleRoute();
  }

  _handleRoute() {
    let route = getRoute();
    let section = route.panel;

    if (hasSection(section) && section !== this.lastSection) {
      this.lastSection = section;
      let storageKey = layoutStorageKey(this._projectId, section, this._themeScope);
      this._layoutStorageKey = storageKey;
      this.ref.layout.$['@storage-key'] = storageKey;

      let saved = readLayout(storageKey);
      if (!layoutMatchesSection(section, saved)) saved = null;
      if (saved) {
        try {
          this.ref.layout.setLayout(structuredClone(saved));
        } catch {
          this._fallbackLayout(section);
        }
      } else {
        this._fallbackLayout(section);
      }
      this._scheduleSubPanelSync();
    }
  }

  _scrollId() {
    return this._themeScope ? `theme-${this._themeScope}-${this._projectId}` : this._projectId;
  }

  _fallbackLayout(section) {
    let defaultTree = this.defaultTrees?.[section];
    if (defaultTree) {
      this.ref.layout.setLayout(structuredClone(defaultTree));
      return;
    }
    let layout = getPortalRuntimeLayout(section, this._projectId === 'global' ? null : this._projectId);
    if (layout) this.ref.layout.setLayout(layout);
  }

  _getSubPanelsForSection(section) {
    let storageKey = layoutStorageKey(this._projectId, section, this._themeScope);
    let fallback = getPortalRuntimeLayout(section, this._projectId === 'global' ? null : this._projectId);
    let tree = readLayout(storageKey);
    if (!layoutMatchesSection(section, tree, fallback)) tree = fallback;
    return LayoutTree.createSidebarSubPanels(tree, panelTypes);
  }

  _scheduleSubPanelSync() {
    clearTimeout(this._subPanelSyncTimer);
    this._subPanelSyncTimer = setTimeout(() => this._syncSubPanels(), 100);
  }

  _syncSubPanels() {
    if (!this.$.active) return;
    let section = getRoute().panel;
    if (!hasSection(section)) return;
    let panelNodes = Array.from(this.ref.layout.querySelectorAll('layout-node[node-type="panel"]'))
      .filter(panel => panel.closest('panel-layout') === this.ref.layout);
    let panels = panelNodes.map((panel, index) => {
      let nodeData = panel.$.nodeData || {};
      let panelType = nodeData.panelType || 'panel';
      let config = panelTypes[panelType] || {};
      return {
        title: config.title || panelType,
        icon: config.icon || 'dashboard',
        panelId: panel.$.nodeId,
        isMaster: index === 0,
      };
    });
    this.ref.sidebar.updateSubPanels(section, panels.length > 1 ? panels : []);
  }
}

PgWorkspace.template = tpl;
PgWorkspace.rootStyles = css;
PgWorkspace.reg('pg-workspace');
