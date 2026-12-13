/**
 * Project scoping of runtime records (tasks, tool events) for views that show Home = all and a project tab = its own.
 * Pure functions: callers pass the current state graph collections.
 */

/**
 * @typedef {object} ProjectScopeLookups
 * @property {Array<{ id: string, path?: string }>} [projects]
 * @property {Record<string, { projectId?: string }>} [chats]
 * @property {Record<string, { projectId?: string, chatId?: string, workflowCardId?: string }>} [tasks]
 * @property {Record<string, { projectId?: string }>} [cards]
 */

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * The registered project whose path contains the given path (the deepest one wins).
 * @param {string} filePath
 * @param {ProjectScopeLookups['projects']} projects
 * @returns {string | null}
 */
export function pathProjectId(filePath, projects = []) {
  let target = text(filePath).replace(/\/+$/, '');
  if (!target.startsWith('/')) return null;
  let match = null;
  for (let project of projects) {
    let root = text(project?.path).replace(/\/+$/, '');
    if (!root || !(target === root || target.startsWith(`${root}/`))) continue;
    if (!match || root.length > match.root.length) {
      match = {
        id: project.id,
        root,
      };
    }
  }
  return match?.id ?? null;
}

/**
 * The project a task or tool event belongs to: its own projectId, then its chat, task or card, then its path.
 * @param {Record<string, any>} record
 * @param {ProjectScopeLookups} lookups
 * @returns {string | null}
 */
export function recordProjectId(record, lookups = {}) {
  if (!record || typeof record !== 'object') return null;
  let { chats = {}, tasks = {}, cards = {}, projects = [] } = lookups;
  let sources = [
    record,
    record.params,
    record.params?.arguments,
    record.args,
    record.arguments,
  ].filter((item) => item && typeof item === 'object');
  for (let source of sources) {
    let projectId = text(source.projectId) || text(source.project_id);
    if (projectId) return projectId;
    let chatId = text(source.chatId) || text(source.chat_id);
    if (chats[chatId]?.projectId) return chats[chatId].projectId;
    let cardId = text(source.workflowCardId) || text(source.cardId) || text(source.card_id);
    if (cards[cardId]?.projectId) return cards[cardId].projectId;
    let taskId = text(source.taskId) || text(source.task_id);
    let task = tasks[taskId];
    if (task && task !== record) {
      let taskProjectId = recordProjectId(task, {
        chats,
        cards,
        projects,
      });
      if (taskProjectId) return taskProjectId;
    }
    let pathId = pathProjectId(source.cwd || source.path || source.project_path || source.projectPath, projects);
    if (pathId) return pathId;
  }
  return null;
}

/**
 * Whether a record is shown in a scope: Home (no project) shows all, a project shows only its own.
 * @param {Record<string, any>} record
 * @param {string | null} scopeProjectId
 * @param {ProjectScopeLookups} lookups
 * @returns {boolean}
 */
export function recordInScope(record, scopeProjectId, lookups = {}) {
  if (!scopeProjectId) return true;
  return recordProjectId(record, lookups) === scopeProjectId;
}

/**
 * Index an array of records by id; objects keyed by id pass through.
 * @param {unknown} collection
 * @returns {Record<string, any>}
 */
export function byId(collection) {
  if (Array.isArray(collection)) {
    return Object.fromEntries(collection.filter((item) => item?.id).map((item) => [
      item.id,
      item,
    ]));
  }
  return collection && typeof collection === 'object' ? /** @type {Record<string, any>} */ (collection) : {};
}
