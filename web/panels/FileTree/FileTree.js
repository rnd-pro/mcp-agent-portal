// @ctx .context/web/panels/file-tree.ctx
import Symbiote from '@symbiotejs/symbiote';
import {
  collapseTree,
  highlightTreePath,
  setTreeItems,
  setupTreePanel,
  showTree,
  showTreePlaceholder,
  syncTreeFilter,
} from 'symbiote-ui/ui/helpers';
import { buildResourceTreeFromEntries } from 'symbiote-ui/contracts';
import 'symbiote-ui/tree/TreePanel';
import 'symbiote-ui/ui/display';
import { api, state, events, emit, getActiveRouteProjectId, skeletonMatchesProject } from '../../explorer-context.js';
import { tPortal } from '../../common/localization.js';
import { panelProjectId, panelShowsProject } from '../../common/workspace-scope.js';
import { frameOrTimeout } from '../../common/frame.js';
import { createLatest, loadInto } from '../../common/request-scope.js';
import template from './FileTree.tpl.js';
import css from './FileTree.css.js';

const TREE_STORAGE_KEY = 'pg-tree-expanded';
// File selections made outside the tree that the tree follows; its own selections carry no source.
const FOLLOWED_SOURCES = new Set(['canvas', 'quick-open']);

export class FileTree extends Symbiote {
  init$ = {
    filterText: '',
    onFilterInput: (event) => {
      this.$.filterText = event.target.value.toLowerCase();
      this._applyFilter();
    },
    onCollapseAll: () => {
      collapseTree(this);
    },
  };

  _treeData = null;
  _treeItems = [];
  _renderedSkeleton = null;
  _pendingSkeleton = false;
  _skeletonRequests = createLatest();
  _treeSyncPending = false;
  _revealedPath = '';
  _teardown = new AbortController();

  initCallback() {
    setupTreePanel(this, {
      storageKey: TREE_STORAGE_KEY,
      onSelect: (item) => this._handleTreeSelect(item),
      onToggle: (item) => this._selectItem(item),
    });
    this._syncTreeWhenReady();
    this.ref.region.setAttribute('retry-text', tPortal('text.retry'));
    this.ref.region.addEventListener('async-state-retry', () => this._fetchSkeleton());

    let { signal } = this._teardown;
    let invalidate = /** @param {CustomEvent} event */ (event) => {
      let { projectId } = event.detail;
      if (projectId !== undefined && projectId !== panelProjectId(this, getActiveRouteProjectId())) return;
      this._skeletonRequests.dispose();
      this._skeletonRequests = createLatest();
      // Mask the retained rows synchronously, including while the region delays its progress indicator.
      this._pendingSkeleton = true;
      this.ref.panel.style.visibility = 'hidden';
      if (event.type === 'skeleton-pending') this.ref.region.setAttribute('state', 'refreshing');
      else this._showSkeletonFailure(event.detail.error || '');
    };
    events.addEventListener('skeleton-pending', invalidate, { signal });
    events.addEventListener('skeleton-cleared', invalidate, { signal });

    // The app loads the skeleton of every project switch; a tree takes only its own workspace's project.
    events.addEventListener('skeleton-loaded', /** @param {CustomEvent} event */ (event) => {
      let projectId = getActiveRouteProjectId();
      if (!panelShowsProject(this, projectId) || !skeletonMatchesProject(event.detail, projectId)) return;
      this._renderTree(event.detail);
      this._highlightActiveFile();
    }, { signal });

    events.addEventListener('skeleton-failed', /** @param {CustomEvent} event */ (event) => {
      let projectId = getActiveRouteProjectId();
      if ((event.detail.projectId || null) !== projectId || !panelShowsProject(this, projectId)) return;
      this._showSkeletonFailure(event.detail.error);
    }, { signal });

    events.addEventListener('file-selected', /** @param {CustomEvent} event */ (event) => {
      if (!panelShowsProject(this, event.detail.projectId || getActiveRouteProjectId())) return;
      if (event.detail.fromRoute || FOLLOWED_SOURCES.has(event.detail.source)) {
        frameOrTimeout(() => this._highlightFile(event.detail.path));
      }
    }, { signal });

    // Wait for the router to register its request in the same task.
    queueMicrotask(() => {
      let projectId = getActiveRouteProjectId();
      if (!panelShowsProject(this, projectId)) return;
      let loaded = state.skeleton
        && state.skeletonProjectId === projectId
        && skeletonMatchesProject(state.skeleton, projectId);
      if (loaded) {
        this._renderTree(state.skeleton);
        this._highlightActiveFile();
      } else if (state.skeletonProjectId !== projectId) {
        this._fetchSkeleton();
      }
    });
  }

  destroyCallback() {
    this._teardown.abort();
    this._skeletonRequests.dispose();
    this._skeletonRequests = createLatest();
  }

  _highlightActiveFile() {
    if (state.activeFile) frameOrTimeout(() => this._highlightFile(state.activeFile));
  }

  _failedText() {
    return tPortal(this._treeItems.length ? 'explorer.filesRefreshFailed' : 'explorer.filesFailed');
  }

  // A failed revalidation cannot reveal retained project files, even if the same workspace stayed mounted.
  _showSkeletonFailure(error) {
    if (this._pendingSkeleton) {
      this._renderedSkeleton = null;
      this._treeData = null;
      this._treeItems = [];
      this._revealedPath = '';
      this.ref.panel.selectedId = '';
      setTreeItems(this, [], this.$.filterText);
    }
    let region = this.ref.region;
    let failedText = this._failedText();
    region.setAttribute('failed-text', failedText);
    region.setAttribute('error-text', /** @type {any} */ (error)?.message || String(error));
    region.setAttribute('status-text', failedText);
    region.setAttribute('state', this._treeItems.length ? 'ready' : 'failed');
  }

  _showTreeReady() {
    this._pendingSkeleton = false;
    this.ref.panel.style.visibility = '';
    let region = this.ref.region;
    region.removeAttribute('error-text');
    region.removeAttribute('status-text');
    region.setAttribute('state', 'ready');
  }

  async _fetchSkeleton() {
    let projectId = getActiveRouteProjectId();
    if (!panelShowsProject(this, projectId)) return;
    this.ref.region.setAttribute('failed-text', this._failedText());
    let result = await loadInto(this.ref.region, this._skeletonRequests, {
      project: projectId || 'global',
      tab: 'explorer',
      panel: 'file-tree',
      operation: 'skeleton',
    }, ({ signal }) => api('/api/skeleton', { projectId }, { signal }), {
      apply: (skeleton) => {
        if (getActiveRouteProjectId() !== projectId) return;
        if (!skeletonMatchesProject(skeleton, projectId)) return;
        state.skeleton = skeleton;
        state.skeletonProjectId = projectId;
        emit('skeleton-loaded', skeleton);
      },
    });
    if (result.status === 'failed' && this._pendingSkeleton) this._showSkeletonFailure(result.error);
  }

  _handleTreeSelect(item) {
    this._selectItem(item);
  }

  _selectItem(item) {
    if (!item || this._pendingSkeleton || !panelShowsProject(this, getActiveRouteProjectId())) return;
    let tree = this.ref.panel || this.ref.tree;
    if (tree) {
      tree.selectedId = item.id;
      // A row picked in a sideways-scrolled tree can sit with its name out of view; show its icon and name.
      requestAnimationFrame(() => tree.scrollSelectedIntoView?.());
    }
    if (item.kind === 'directory') {
      this._revealedPath = `${item.path}/`;
      emit('file-selected', { path: `${item.path}/` });
      return;
    }
    state.activeFile = item.path;
    this._revealedPath = item.path;
    emit('file-selected', { path: item.path });
  }

  _setPlaceholder(text) {
    showTreePlaceholder(this, text);
  }

  // Only a newly active file is scrolled into view; a tree refresh re-selects the same file and keeps both offsets.
  _highlightFile(path) {
    let scroll = path !== this._revealedPath;
    this._revealedPath = path;
    if (path.endsWith('/')) {
      let dir = path.replace(/\/$/, '');
      highlightTreePath(this, dir, { scroll });
      return;
    }

    highlightTreePath(this, path, { scroll });
  }

  _buildResourceEntries(skeleton) {
    const files = new Map();
    const nodes = skeleton.n || {};

    for (const node of Object.values(nodes)) {
      if (node.f) {
        const meta = files.get(node.f) || { exports: 0, classes: 0 };
        meta.classes++;
        files.set(node.f, meta);
      }
    }

    const exportsByFile = skeleton.X || {};
    for (const [file, exports] of Object.entries(exportsByFile)) {
      const meta = files.get(file) || { exports: 0, classes: 0 };
      meta.exports = exports.length;
      files.set(file, meta);
    }

    const sourceFiles = skeleton.f || {};
    for (const [dir, names] of Object.entries(sourceFiles)) {
      for (const name of names) {
        const file = dir === './' ? name : `${dir}${name}`;
        if (!files.has(file)) {
          files.set(file, { exports: 0, classes: 0 });
        }
      }
    }

    const assetFiles = skeleton.a || {};
    for (const [dir, names] of Object.entries(assetFiles)) {
      for (const name of names) {
        const file = dir === './' ? name : `${dir}${name}`;
        if (!files.has(file)) {
          files.set(file, { exports: 0, classes: 0, nonSource: true });
        }
      }
    }

    return [...files.entries()].map(([file, meta]) => {
      let name = file.split('/').pop();
      let badges = [];
      if (meta.exports > 0) badges.push(`${meta.exports}f`);
      if (meta.classes > 0) badges.push(`${meta.classes}c`);

      return {
        id: file,
        kind: 'file',
        label: name,
        path: file,
        icon: FileTree._getFileIcon(name),
        badges: badges.length > 0 ? [badges.join(' ')] : [],
        draggable: true,
        payload: file,
        muted: Boolean(meta.nonSource),
      };
    });
  }

  _renderTree(skeleton) {
    if (skeleton === this._renderedSkeleton && skeleton) {
      this._showTreeReady();
      return;
    }
    this._renderedSkeleton = skeleton;
    this._treeItems = [];
    this._showTreeReady();
    if (!skeleton) {
      this._setPlaceholder(tPortal('text.noFilesFound'));
      return;
    }

    this._treeData = this._buildResourceEntries(skeleton);
    if (this._treeData.length === 0) {
      setTreeItems(this, [], this.$.filterText);
      this._setPlaceholder(tPortal('text.noFilesFound'));
      return;
    }

    this._treeItems = buildResourceTreeFromEntries(this._treeData, {
      directoryIcon: 'folder',
      fileIcon: 'insert_drive_file',
      draggable: true,
    });
    showTree(this);
    this._syncTreeItems();
  }

  static _getFileIcon(name) {
    return name.endsWith('.html') ? 'html'
      : name.endsWith('.css') || name.endsWith('.css.js') ? 'css'
        : name.endsWith('.tpl.js') ? 'web'
          : name.endsWith('.json') ? 'data_object'
            : name.endsWith('.md') ? 'description'
              : name.endsWith('.svg') || name.endsWith('.png') || name.endsWith('.jpg') ? 'image'
                : name.endsWith('.woff2') || name.endsWith('.ttf') ? 'font_download'
                  : 'insert_drive_file';
  }

  _applyFilter() {
    syncTreeFilter(this, this.$.filterText);
  }

  _syncTreeItems() {
    showTree(this);
    setTreeItems(this, this._treeItems, this.$.filterText);
    this._syncDirectTreePanel();
    this._syncTreeWhenReady();
  }

  _syncTreeWhenReady() {
    if (this._treeSyncPending) return;
    this._treeSyncPending = true;
    Promise.all([
      customElements.whenDefined('sn-tree-panel'),
      customElements.whenDefined('sn-tree-view'),
    ]).then(() => {
      frameOrTimeout(() => {
        this._treeSyncPending = false;
        setupTreePanel(this, {
          storageKey: TREE_STORAGE_KEY,
          onSelect: (item) => this._handleTreeSelect(item),
          onToggle: (item) => this._selectItem(item),
        });
        if (this._treeItems.length > 0) {
          showTree(this);
          setTreeItems(this, this._treeItems, this.$.filterText);
          this._syncDirectTreePanel();
        }
      });
    }).catch(() => {
      this._treeSyncPending = false;
    });
  }

  _syncDirectTreePanel() {
    let panel = this.ref?.panel || this.querySelector('sn-tree-panel');
    if (!panel?.setItems) return;
    panel.setItems(this._treeItems);
    panel.filterText = this.$.filterText;
    panel.showTree?.();
  }
}

FileTree.template = template;
FileTree.rootStyles = css;
FileTree.reg('pg-file-tree');
