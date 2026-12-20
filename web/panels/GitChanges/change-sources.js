// The repositories one Changes view shows and their loading state. A project tab shows its own project; the Global
// tab shows every registered project, each loaded on its own through the read-only project routes. Every change, the
// selection and the route state are keyed by project id: a project resolves to one repository on the server, and two
// projects never share a key even when their changed files have the same path.

export const CHANGE_LIST_CONCURRENCY = 4;

export const GROUP_STATUS = {
  loading: 'loading',
  changed: 'changed',
  empty: 'empty',
  notRepository: 'not-repository',
  failed: 'failed',
};

/**
 * @typedef {object} ChangeTarget
 * @property {string} projectId
 * @property {string} area staged, unstaged or untracked
 * @property {string} path relative to the project folder
 */

/**
 * @typedef {object} ChangeGroup
 * @property {string} projectId
 * @property {string} status one of GROUP_STATUS
 * @property {any} data the last change list of the project, kept while a refresh runs or after a refresh failed
 * @property {string} error the message of the last failed request, empty after a success
 * @property {boolean} busy a request of this project is running
 */

/**
 * @param {ChangeTarget} target
 * @returns {string}
 */
export function changeKey({ projectId, area, path }) {
  return JSON.stringify([
    projectId,
    area,
    path,
  ]);
}

/**
 * The selected change named by route parameters (`repo`, `area`, `file`), or null.
 * @param {Record<string, string|undefined>} query
 * @returns {ChangeTarget|null}
 */
export function readChangeSelection(query = {}) {
  let { repo, area, file } = query;
  if (!repo || !area || !file) return null;
  return {
    projectId: repo,
    area,
    path: file,
  };
}

/**
 * Route parameters of a selected change; null values remove them.
 * @param {ChangeTarget|null} target
 * @returns {{ repo: string|null, area: string|null, file: string|null }}
 */
export function changeSelectionParams(target) {
  return {
    repo: target?.projectId || null,
    area: target?.area || null,
    file: target?.path || null,
  };
}

/**
 * @param {any} data a change list of one project
 * @returns {string}
 */
function statusOf(data) {
  if (data?.repository === false) return GROUP_STATUS.notRepository;
  return data?.totals?.files ? GROUP_STATUS.changed : GROUP_STATUS.empty;
}

/**
 * Counts for the status line of the Global view.
 * @param {ChangeGroup[]} groups
 */
export function summarizeGroups(groups) {
  let summary = {
    total: groups.length,
    loading: 0,
    settled: 0,
    failed: 0,
    changed: 0,
    files: 0,
  };
  for (let group of groups) {
    if (group.status === GROUP_STATUS.loading) summary.loading += 1;
    else summary.settled += 1;
    if (group.status === GROUP_STATUS.failed) summary.failed += 1;
    if (group.status === GROUP_STATUS.changed) {
      summary.changed += 1;
      summary.files += group.data.totals.files;
    }
  }
  return summary;
}

/**
 * Loads the change lists of a set of projects: each project on its own, a few at a time. A slow or failed project
 * holds back no other; a refresh keeps the shown list until the new one arrives; an answer to a request that a newer
 * request, a removed project or `dispose()` replaced is dropped.
 */
export class ChangeSources {
  /** @type {Map<string, ChangeGroup & { generation: number, controller: AbortController|null }>} */
  #groups = new Map();
  /** @type {Array<() => Promise<void>>} */
  #queue = [];
  #running = 0;
  #disposed = false;

  /**
   * @param {object} options
   * @param {(projectId: string, signal: AbortSignal) => Promise<any>} options.fetchList
   * @param {(projectId: string) => void} options.onUpdate
   * @param {number} [options.concurrency]
   */
  constructor({ fetchList, onUpdate, concurrency = CHANGE_LIST_CONCURRENCY }) {
    this.fetchList = fetchList;
    this.onUpdate = onUpdate;
    this.concurrency = concurrency;
  }

  /** @returns {ChangeGroup[]} in the order of `setProjects` */
  get groups() {
    return [...this.#groups.values()];
  }

  /**
   * @param {string} projectId
   * @returns {ChangeGroup|null}
   */
  group(projectId) {
    return this.#groups.get(projectId) || null;
  }

  /**
   * Shows these projects in this order; loads the new ones and forgets the others.
   * @param {string[]} projectIds
   */
  setProjects(projectIds) {
    let previous = this.#groups;
    this.#groups = new Map();
    for (let projectId of projectIds) {
      let group = previous.get(projectId);
      previous.delete(projectId);
      if (!group) {
        group = {
          projectId,
          status: GROUP_STATUS.loading,
          data: null,
          error: '',
          busy: false,
          generation: 0,
          controller: null,
        };
        this.#groups.set(projectId, group);
        this.#load(group);
        continue;
      }
      this.#groups.set(projectId, group);
    }
    for (let group of previous.values()) this.#cancel(group);
  }

  /** Reloads every shown project. */
  refresh() {
    for (let group of this.#groups.values()) this.#load(group);
  }

  /**
   * Reloads one shown project, as its Retry does.
   * @param {string} projectId
   */
  reload(projectId) {
    let group = this.#groups.get(projectId);
    if (group) this.#load(group);
  }

  dispose() {
    this.#disposed = true;
    this.#queue = [];
    for (let group of this.#groups.values()) this.#cancel(group);
  }

  #cancel(group) {
    group.generation += 1;
    group.controller?.abort();
    group.controller = null;
    group.busy = false;
  }

  #load(group) {
    this.#cancel(group);
    let generation = group.generation;
    group.busy = true;
    group.error = '';
    this.#enqueue(async () => {
      if (this.#isStale(group, generation)) return;
      let controller = new AbortController();
      group.controller = controller;
      try {
        let data = await this.fetchList(group.projectId, controller.signal);
        if (this.#isStale(group, generation)) return;
        group.data = data;
        group.status = statusOf(data);
      } catch (error) {
        if (this.#isStale(group, generation)) return;
        group.error = error?.message || String(error);
        if (!group.data) group.status = GROUP_STATUS.failed;
      }
      group.busy = false;
      group.controller = null;
      this.onUpdate(group.projectId);
    });
    this.onUpdate(group.projectId);
  }

  #isStale(group, generation) {
    return this.#disposed || group.generation !== generation || this.#groups.get(group.projectId) !== group;
  }

  #enqueue(task) {
    this.#queue.push(task);
    this.#drain();
  }

  #drain() {
    while (this.#running < this.concurrency && this.#queue.length) {
      let task = this.#queue.shift();
      this.#running += 1;
      task().finally(() => {
        this.#running -= 1;
        this.#drain();
      });
    }
  }
}
