import { Symbiote } from '@symbiotejs/symbiote';
import { parseGitDiffPatch, sharedUiStyles } from 'symbiote-ui/ui';
import { api, getActiveRouteProjectId } from '../../app.js';
import { tPortal } from '../../common/localization.js';
import template from './GitChanges.tpl.js';
import css from './GitChanges.css.js';
import './GitChangeItem.js';

function changeKey(file) {
  return `${file.area}:${file.path}`;
}

function splitPath(filePath) {
  let index = filePath.lastIndexOf('/');
  return {
    name: index >= 0 ? filePath.slice(index + 1) : filePath,
    folder: index >= 0 ? filePath.slice(0, index) : '',
  };
}

function countText(value, sign) {
  return Number.isFinite(value) && value > 0 ? `${sign}${value}` : '';
}

export class GitChanges extends Symbiote {
  init$ = {
    stagedFiles: [],
    unstagedFiles: [],
    hasFiles: false,
    hasStaged: false,
    hasUnstaged: false,
    summaryText: '',
    totalAdditionsText: '',
    totalDeletionsText: '',
    listNotice: '',
    hasSelection: false,
    detailTitle: '',
    detailDescription: '',
    detailEmptyText: tPortal('text.loadingDots'),
    diffNotice: '',
    diffEmptyText: '',
    hasDiff: false,
    onRefresh: () => this.loadChanges(),
  };

  /** @type {Map<string, any>} */
  #files = new Map();
  #selectedKey = '';
  #listRequestId = 0;
  #diffRequestId = 0;

  // Coming back to the window or to this section reloads the list, as editors refresh their change views.
  #onReturn = () => {
    if (this.isConnected && this.offsetParent) this.loadChanges();
  };

  initCallback() {
    this.addEventListener('git-change-select', (event) => this.selectChange(event.detail?.key));
    window.addEventListener('focus', this.#onReturn);
    window.addEventListener('hashchange', this.#onReturn);
    this.loadChanges();
  }

  destroyCallback() {
    window.removeEventListener('focus', this.#onReturn);
    window.removeEventListener('hashchange', this.#onReturn);
  }

  get projectId() {
    let workspaceProjectId = this.closest('pg-workspace')?.getAttribute('project-id');
    if (workspaceProjectId && workspaceProjectId !== 'global') return workspaceProjectId;
    return getActiveRouteProjectId();
  }

  #projectParams(extra = {}) {
    let projectId = this.projectId;
    return {
      ...(projectId ? { projectId } : {}),
      ...extra,
    };
  }

  async loadChanges() {
    let requestId = ++this.#listRequestId;
    try {
      let data = await api('/api/git/changes', this.#projectParams());
      if (requestId !== this.#listRequestId) return;
      if (data.error) throw new Error(data.error);
      this.#showChanges(data);
    } catch (error) {
      if (requestId !== this.#listRequestId) return;
      this.#showChanges(null, tPortal('text.errorWithMessage', { message: error.message }));
    }
  }

  #toItem(file) {
    let { name, folder } = splitPath(file.path);
    let statusLabel = tPortal(`text.changesStatus.${file.status}`);
    return {
      key: changeKey(file),
      name,
      folder: file.oldPath ? tPortal('text.changesRenamedFrom', { path: file.oldPath }) : folder,
      status: file.status,
      statusLabel,
      additionsText: countText(file.additions, '+'),
      deletionsText: countText(file.deletions, '-'),
      isActive: changeKey(file) === this.#selectedKey,
    };
  }

  #showChanges(data, errorText = '') {
    let staged = data?.staged || [];
    let unstaged = data?.unstaged || [];
    this.#files = new Map([
      ...staged,
      ...unstaged,
    ].map((file) => [
      changeKey(file),
      file,
    ]));

    let emptyText = errorText;
    if (!emptyText && data?.repository === false) emptyText = tPortal('text.changesNotRepository');
    if (!emptyText && this.#files.size === 0) emptyText = tPortal('text.changesNone');

    this.$.stagedFiles = staged.map((file) => this.#toItem(file));
    this.$.unstagedFiles = unstaged.map((file) => this.#toItem(file));
    this.$.hasStaged = staged.length > 0;
    this.$.hasUnstaged = unstaged.length > 0;
    this.$.hasFiles = this.#files.size > 0;
    this.$.detailEmptyText = emptyText || tPortal('text.changesSelectFile');
    this.$.summaryText = data?.repository
      ? (data.branch
        ? tPortal('text.changesSummary', { branch: data.branch, files: data.totals.files })
        : tPortal('text.changesSummaryDetached', { head: data.head || '', files: data.totals.files }))
      : '';
    this.$.totalAdditionsText = countText(data?.totals?.additions, '+');
    this.$.totalDeletionsText = countText(data?.totals?.deletions, '-');
    this.$.listNotice = data?.truncated ? tPortal('text.changesListTruncated', { count: this.#files.size }) : '';

    if (this.#selectedKey && this.#files.has(this.#selectedKey)) {
      this.selectChange(this.#selectedKey);
    } else {
      this.#clearSelection();
    }
  }

  #clearSelection() {
    this.#selectedKey = '';
    this.#diffRequestId++;
    this.$.hasSelection = false;
    this.$.detailTitle = '';
    this.$.detailDescription = '';
  }

  #markActive() {
    for (let listKey of [
      'stagedFiles',
      'unstagedFiles',
    ]) {
      this.$[listKey] = this.$[listKey].map((item) => ({
        ...item,
        isActive: item.key === this.#selectedKey,
      }));
    }
  }

  async selectChange(key) {
    let file = this.#files.get(key);
    if (!file) return;
    let changed = key !== this.#selectedKey;
    this.#selectedKey = key;
    if (changed) this.#markActive();

    this.$.hasSelection = true;
    this.$.detailTitle = file.path;
    let statusLabel = tPortal(`text.changesStatus.${file.status}`);
    this.$.detailDescription = file.area === 'untracked'
      ? statusLabel
      : `${statusLabel}, ${tPortal(`text.changesArea.${file.area}`)}`;

    let requestId = ++this.#diffRequestId;
    try {
      let diff = await api('/api/git/diff', this.#projectParams({
        path: file.path,
        area: file.area,
        ...(file.oldPath ? { oldPath: file.oldPath } : {}),
      }));
      if (requestId !== this.#diffRequestId) return;
      if (diff.error) throw new Error(diff.error);
      this.#showDiff(file, diff);
    } catch (error) {
      if (requestId !== this.#diffRequestId) return;
      this.#showDiffMessage(tPortal('text.errorWithMessage', { message: error.message }));
    }
  }

  #showDiffMessage(text) {
    this.$.hasDiff = false;
    this.$.diffNotice = '';
    this.$.diffEmptyText = text;
  }

  #showDiff(file, diff) {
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
