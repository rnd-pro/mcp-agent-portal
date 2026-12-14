import { Symbiote } from '@symbiotejs/symbiote';
import { buildHash, parseQuery } from 'symbiote-ui/layout';
import { parseGitDiffPatch } from 'symbiote-ui/ui/display';
import { sharedUiStyles } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/list';
import { getActiveRouteProjectId, whenProjectRegistrySettled } from '../../explorer-context.js';
import { state as dashState, events as dashEvents } from '../../dashboard-state.js';
import { tPortal } from '../../common/localization.js';
import { loadSourceEngine } from '../../common/source-engine.js';
import { projectName } from '../../common/project-name.js';
import {
  ChangeSources,
  GROUP_STATUS,
  changeKey,
  changeSelectionParams,
  readChangeSelection,
  summarizeGroups,
} from './change-sources.js';
import { repositoryLabel, toGroupView } from './change-group-view.js';
import template from './GitChanges.tpl.js';
import css from './GitChanges.css.js';
import './GitChangeGroup.js';
import './ReviewSet.js';

const GLOBAL_WORKSPACE_ID = 'global';
const CHANGES_SECTION = 'changes';

// The address as it is now: a selection replaces it without a hashchange, so the router context can lag behind.
function readHashRoute() {
  let [path, query = ''] = location.hash.replace(/^#/, '').split('?');
  let [panel = '', ...subpath] = path.split('/');
  return {
    panel,
    subpath: subpath.join('/'),
    query: parseQuery(query),
  };
}

/**
 * Reads one read-only Git route of a project; the server's error text becomes the error message.
 * @param {string} route
 * @param {Record<string, string>} params
 * @param {AbortSignal} [signal]
 */
async function requestGit(route, params, signal) {
  let response = await fetch(`${route}?${new URLSearchParams(params)}`, {
    signal,
  });
  let data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

// Uncommitted Git changes with a read-only diff. In a project tab it shows that project; on the Global tab it shows
// every registered project, grouped by project and repository, each loading and failing on its own.
export class GitChanges extends Symbiote {
  init$ = {
    groups: [],
    hasGroups: false,
    listStatusText: tPortal('text.loadingDots'),
    listBusy: false,
    listBusyAttr: 'true',
    hasSelection: false,
    detailTitle: '',
    detailDescription: '',
    detailEmptyText: '',
    diffState: 'idle',
    diffFailedText: '',
    diffErrorText: '',
    diffStatusText: '',
    diffNotice: '',
    diffEmptyText: '',
    hasDiff: false,
    onRefresh: () => this.loadChanges(),
  };

  /** @type {ChangeSources|null} */
  #sources = null;
  /** @type {Map<string, { projectId: string, file: any }>} */
  #files = new Map();
  /** @type {import('./change-sources.js').ChangeTarget|null} */
  #selected = null;
  #diffRequestId = 0;
  #diffController = null;
  #isGlobal = false;
  #workspaceId = GLOBAL_WORKSPACE_ID;
  #routeWasOwn = false;

  // Coming back to the window or to this section reloads the lists, as editors refresh their change views. A route
  // change can also name another selected change (a deep link, a return to this tab). A route of another tab leaves
  // this view as it is: the hash changes before the tab's workspace is hidden. Other parameters of this view's route
  // (a chat opened beside it) reload nothing.
  #onReturn = (reload = false) => {
    let own = this.isConnected && this.#routeIsOwn();
    let entered = own && !this.#routeWasOwn;
    this.#routeWasOwn = own;
    if (!own) return;
    if (this.#syncReviewMode()) return;
    let selected = this.#ownSelection(this.#routeSelection());
    let key = selected ? changeKey(selected) : '';
    if (key !== (this.#selected ? changeKey(this.#selected) : '')) {
      if (!selected) {
        this.#clearSelection({
          writeRoute: false,
        });
      } else if (this.#files.has(key)) {
        this.selectChange(key);
      } else {
        // The named change is not listed yet: the old one goes away and the new one opens when its list arrives.
        this.#clearSelection({
          writeRoute: false,
        });
        this.#selected = selected;
        reload = true;
      }
    }
    if (reload || entered) this.loadChanges();
  };

  #onFocus = () => this.#onReturn(true);

  #onHashChange = () => this.#onReturn();

  // A group's Retry reloads that project; the diff's Retry loads the selected diff again.
  #onRetry = (/** @type {Event} */ event) => {
    let group = /** @type {any} */ (/** @type {Element} */ (event.target).closest('pg-git-change-group'));
    if (group) {
      this.#sources?.reload(group.$.projectId);
    } else if (this.#selected) {
      this.selectChange(changeKey(this.#selected));
    }
  };

  #onProjectsChanged = () => this.#syncProjects();

  initCallback() {
    let workspaceId = this.closest('pg-workspace')?.getAttribute('project-id') || null;
    this.#workspaceId = workspaceId || getActiveRouteProjectId() || GLOBAL_WORKSPACE_ID;
    this.#isGlobal = this.#workspaceId === GLOBAL_WORKSPACE_ID;
    this.#sources = new ChangeSources({
      fetchList: (projectId, signal) => requestGit('/api/git/changes', {
        projectId,
      }, signal),
      onUpdate: (projectId) => this.#onGroupUpdate(projectId),
    });
    this.ref.diff.setSourceEngine(loadSourceEngine);
    this.addEventListener('git-change-select', (event) => this.selectChange(event.detail?.key));
    this.addEventListener('async-state-retry', this.#onRetry);
    this.#routeWasOwn = this.#routeIsOwn();
    window.addEventListener('focus', this.#onFocus);
    window.addEventListener('hashchange', this.#onHashChange);
    if (this.#isGlobal) {
      dashEvents.addEventListener('projects-history-updated', this.#onProjectsChanged);
      whenProjectRegistrySettled().then(() => this.#syncProjects());
    } else {
      this.#selected = this.#ownSelection(this.#routeSelection(), this.#workspaceId);
      this.#sources.setProjects([this.#workspaceId]);
      this.#render();
    }
    this.#syncReviewMode();
  }

  /** @returns {boolean} whether the address shows this view: the Changes section of this view's tab */
  #routeIsOwn() {
    let route = readHashRoute();
    return route.panel === CHANGES_SECTION && (route.query.project || GLOBAL_WORKSPACE_ID) === this.#workspaceId;
  }

  /**
   * A review address (`review=<set id>` or `card=<card id>`) shows the task's review set in place of the working
   * changes; any other address of this view shows the working changes again.
   * @returns {boolean} whether the view is in review mode
   */
  #syncReviewMode() {
    let query = this.#routeIsOwn() ? readHashRoute().query : {};
    let target = query.review || query.card ? {
      setId: query.review || '',
      cardId: query.card || '',
      projectId: this.#isGlobal ? null : this.#workspaceId,
    } : null;
    this.toggleAttribute('review-mode', Boolean(target));
    this.ref.review.hidden = !target;
    if (target) this.ref.review.open(target);
    return Boolean(target);
  }

  #routeSelection() {
    return this.#routeIsOwn() ? readChangeSelection(readHashRoute().query) : null;
  }

  /**
   * A selection this view can show: in a project tab only a change of that project; on the Global tab a change of a
   * registered project.
   * @param {import('./change-sources.js').ChangeTarget|null} selection
   * @param {string|null} [projectId] the project of a project tab, before its group exists
   */
  #ownSelection(selection, projectId = null) {
    if (!selection) return null;
    if (this.#isGlobal) {
      let registered = (dashState.projectHistory || []).some((project) => project.id === selection.projectId);
      return registered ? selection : null;
    }
    let ownProjectId = projectId || this.#sources?.groups[0]?.projectId;
    return selection.projectId === ownProjectId ? selection : null;
  }

  destroyCallback() {
    window.removeEventListener('focus', this.#onFocus);
    window.removeEventListener('hashchange', this.#onHashChange);
    dashEvents.removeEventListener('projects-history-updated', this.#onProjectsChanged);
    this.#sources?.dispose();
    this.#cancelDiff();
  }

  // The Global tab lists every project the Portal has registered: the server answers for these ids only.
  #syncProjects() {
    if (!this.#sources) return;
    this.#selected = this.#ownSelection(this.#selected || this.#routeSelection());
    this.#sources.setProjects((dashState.projectHistory || []).map((project) => project.id));
    this.#render();
  }

  loadChanges() {
    this.#sources?.refresh();
    this.#render();
  }

  #onGroupUpdate(projectId) {
    this.#render();
    let selected = this.#selected;
    if (!selected || selected.projectId !== projectId) return;
    let group = this.#sources.group(projectId);
    if (group.busy) return;
    if (this.#files.has(changeKey(selected))) {
      this.selectChange(changeKey(selected), {
        reload: true,
      });
    } else if (group.status !== GROUP_STATUS.failed) {
      this.#clearSelection();
    }
  }

  #render() {
    let groups = this.#sources.groups;
    this.#files = new Map();
    let selectedKey = this.#selected ? changeKey(this.#selected) : '';
    this.$.groups = groups.map((group) => {
      let view = toGroupView(group, {
        showHeading: this.#isGlobal,
        title: projectName(group.projectId),
        selectedKey,
      });
      for (let [key, file] of view.files) this.#files.set(key, { projectId: group.projectId, file });
      return view.state;
    });
    this.$.hasGroups = groups.length > 0;
    let summary = summarizeGroups(groups);
    let busy = groups.some((group) => group.busy);
    this.$.listBusy = busy;
    this.$.listBusyAttr = busy ? 'true' : 'false';
    this.$.listStatusText = this.#isGlobal ? this.#globalStatus(summary, busy) : '';
    if (!this.$.hasSelection) this.$.detailEmptyText = this.#detailEmptyText(summary);
  }

  #detailEmptyText(summary) {
    if (summary.changed) return tPortal('text.changesSelectFile');
    if (summary.loading || !summary.total) return '';
    if (!this.#isGlobal) return this.$.groups[0]?.statusText || '';
    return summary.failed ? '' : tPortal('text.changesNone');
  }

  #globalStatus(summary, busy) {
    if (!summary.total) return busy ? tPortal('text.loadingDots') : tPortal('text.changesNoProjects');
    if (summary.loading) return tPortal('text.changesLoadingProjects', { done: summary.settled, total: summary.total });
    let text = tPortal('text.changesProjectsSummary', { total: summary.total, changed: summary.changed, files: summary.files });
    if (summary.failed) text = `${text}. ${tPortal('text.changesProjectsFailed', { count: summary.failed })}`;
    return busy ? `${text}. ${tPortal('text.changesRefreshing')}` : text;
  }

  #writeSelectionToRoute() {
    if (!this.#routeIsOwn()) return;
    let route = readHashRoute();
    let params = {
      ...route.query,
      ...changeSelectionParams(this.#selected),
    };
    // The selection replaces the route without a hashchange, as an Explorer file does; the workspace keeps it.
    history.replaceState(null, '', `#${buildHash(route.panel, route.subpath, params)}`);
  }

  /**
   * @param {{ writeRoute?: boolean }} [options] the route keeps a selection it names when that change is still loading
   */
  #clearSelection({ writeRoute = true } = {}) {
    this.#cancelDiff();
    this.#selected = null;
    this.$.hasSelection = false;
    this.$.detailTitle = '';
    this.$.detailDescription = '';
    this.$.hasDiff = false;
    if (writeRoute) this.#writeSelectionToRoute();
    this.#render();
  }

  #cancelDiff() {
    this.#diffRequestId += 1;
    this.#diffController?.abort();
    this.#diffController = null;
    this.$.diffState = 'idle';
    this.$.diffErrorText = '';
    this.$.diffStatusText = '';
  }

  /**
   * @param {string} key
   * @param {{ reload?: boolean }} [options] a reload keeps a shown diff until the new one arrives
   */
  async selectChange(key, options = {}) {
    let entry = this.#files.get(key);
    if (!entry) return;
    let {
      projectId,
      file,
    } = entry;
    let keepShownDiff = Boolean(options.reload) && this.$.hasDiff;
    let changed = key !== (this.#selected ? changeKey(this.#selected) : '');
    this.#selected = {
      projectId,
      area: file.area,
      path: file.path,
    };
    if (changed) {
      this.#writeSelectionToRoute();
      this.#render();
    }

    this.$.hasSelection = true;
    this.$.detailTitle = file.path;
    let statusLabel = tPortal(`text.changesStatus.${file.status}`);
    let details = file.area === 'untracked' ? statusLabel : `${statusLabel}, ${tPortal(`text.changesArea.${file.area}`)}`;
    this.$.detailDescription = this.#isGlobal ? `${projectName(projectId)}: ${details}` : details;

    this.#cancelDiff();
    let requestId = this.#diffRequestId;
    let controller = new AbortController();
    this.#diffController = controller;
    // Another file's diff goes at once: the region shows its placeholder; a reload keeps the shown diff under progress.
    if (keepShownDiff) {
      this.$.diffState = 'refreshing';
    } else {
      this.$.hasDiff = false;
      this.$.diffNotice = '';
      this.$.diffEmptyText = '';
      this.$.diffState = 'loading';
    }
    try {
      let diff = await requestGit('/api/git/diff', {
        projectId,
        path: file.path,
        area: file.area,
        ...(file.oldPath ? { oldPath: file.oldPath } : {}),
      }, controller.signal);
      if (requestId !== this.#diffRequestId) return;
      this.#showDiff(file, diff, this.#sources.group(projectId)?.data);
      this.$.diffState = 'ready';
    } catch (error) {
      if (requestId !== this.#diffRequestId) return;
      let failedText = tPortal(keepShownDiff ? 'changes.diffRefreshFailed' : 'changes.diffFailed');
      this.$.diffFailedText = failedText;
      this.$.diffErrorText = error.message;
      this.$.diffStatusText = failedText;
      this.$.diffState = keepShownDiff ? 'ready' : 'failed';
    }
    this.#diffController = null;
  }

  #showDiffMessage(text) {
    this.$.hasDiff = false;
    this.$.diffNotice = '';
    this.$.diffEmptyText = text;
  }

  /**
   * @param {any} file
   * @param {any} diff
   * @param {any} list the project's change list: repository name and the HEAD the working change is based on
   */
  #showDiff(file, diff, list) {
    if (diff.binary) {
      this.#showDiffMessage(tPortal('text.changesBinary'));
      return;
    }
    let parsed = parseGitDiffPatch(diff.patch);
    if (!parsed?.hunks?.length) {
      this.#showDiffMessage(tPortal(file.oldPath ? 'text.changesPathOnly' : 'text.changesNoText'));
      return;
    }
    this.ref.diff.setDiffData({
      ...parsed,
      path: file.path,
      originalPath: file.oldPath || file.path,
      modifiedPath: file.path,
      repository: repositoryLabel(list),
      revision: list?.head || '',
      originalRevision: list?.head || '',
    });
    this.$.diffEmptyText = '';
    this.$.diffNotice = diff.truncated
      ? tPortal('text.changesDiffTruncated', { shown: diff.shownLines, total: diff.totalLines })
      : '';
    this.$.hasDiff = true;
  }
}

GitChanges.template = template;
GitChanges.rootStyles = sharedUiStyles + css;
GitChanges.reg('pg-git-changes');

export default GitChanges;
