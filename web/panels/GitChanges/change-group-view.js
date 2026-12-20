import { tPortal } from '../../common/localization.js';
import { GROUP_STATUS, changeKey } from './change-sources.js';

function countText(value, sign) {
  return Number.isFinite(value) && value > 0 ? `${sign}${value}` : '';
}

function splitPath(filePath) {
  let index = filePath.lastIndexOf('/');
  return {
    name: index >= 0 ? filePath.slice(index + 1) : filePath,
    folder: index >= 0 ? filePath.slice(0, index) : '',
  };
}

/**
 * @param {any} data a change list of one project
 * @returns {string} the repository's top folder name, with the project folder inside it when there is one
 */
export function repositoryLabel(data) {
  if (!data?.repositoryName) return '';
  return data.repositoryPrefix ? `${data.repositoryName}/${data.repositoryPrefix}` : data.repositoryName;
}

function summaryText(data) {
  if (!data?.repository) return '';
  return data.branch
    ? tPortal('text.changesSummary', { branch: data.branch, files: data.totals.files })
    : tPortal('text.changesSummaryDetached', { head: data.head || '', files: data.totals.files });
}

const STATUS_TEXT_KEYS = {
  [GROUP_STATUS.notRepository]: 'text.changesNotRepository',
  [GROUP_STATUS.empty]: 'text.changesNone',
};

/**
 * The group's load region: a placeholder on the first load, a progress bar over a shown list while it refreshes, a
 * failed state with Retry when nothing loaded and a notice with Retry over a kept list after a failed refresh.
 * @param {import('./change-sources.js').ChangeGroup} group
 * @returns {{ state: string, failedText: string }}
 */
function groupRegion(group) {
  let failedText = tPortal(group.data ? 'changes.refreshFailed' : 'changes.loadFailed');
  if (group.error) {
    return {
      state: group.data ? 'ready' : 'failed',
      failedText,
    };
  }
  let state = 'ready';
  if (group.busy) state = group.data ? 'refreshing' : 'loading';
  return {
    state,
    failedText,
  };
}

/**
 * The state of one `pg-git-change-group` and its changed files keyed by project and change.
 * @param {import('./change-sources.js').ChangeGroup} group
 * @param {{ showHeading: boolean, title: string, selectedKey: string }} options
 * @returns {{ state: Record<string, any>, files: Map<string, any> }}
 */
export function toGroupView(group, { showHeading, title, selectedKey }) {
  let data = group.data;
  let files = new Map();
  let toItem = (file) => {
    let key = changeKey({
      projectId: group.projectId,
      area: file.area,
      path: file.path,
    });
    files.set(key, file);
    let { name, folder } = splitPath(file.path);
    return {
      key,
      name,
      folder: file.oldPath ? tPortal('text.changesRenamedFrom', { path: file.oldPath }) : folder,
      status: file.status,
      statusLabel: tPortal(`text.changesStatus.${file.status}`),
      additionsText: countText(file.additions, '+'),
      deletionsText: countText(file.deletions, '-'),
      isActive: key === selectedKey,
    };
  };
  let stagedFiles = (data?.staged || []).map(toItem);
  let unstagedFiles = (data?.unstaged || []).map(toItem);
  let region = groupRegion(group);
  let statusKey = group.error ? '' : STATUS_TEXT_KEYS[group.status];
  let repository = repositoryLabel(data);
  return {
    files,
    state: {
      projectId: group.projectId,
      showHeading,
      title,
      repositoryLabel: repository === title ? '' : repository,
      summaryText: summaryText(data),
      additionsText: countText(data?.totals?.additions, '+'),
      deletionsText: countText(data?.totals?.deletions, '-'),
      regionState: region.state,
      failedText: region.failedText,
      errorText: group.error,
      regionStatusText: group.error ? region.failedText : '',
      statusText: statusKey ? tPortal(statusKey) : '',
      noticeText: data?.truncated ? tPortal('text.changesListTruncated', { count: files.size }) : '',
      stagedFiles,
      unstagedFiles,
      hasStaged: stagedFiles.length > 0,
      hasUnstaged: unstagedFiles.length > 0,
    },
  };
}
