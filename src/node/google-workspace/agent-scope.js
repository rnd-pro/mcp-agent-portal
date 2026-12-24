// Per-route file scope of the agents' Google tools on the Portal hub (P3 option B). Off unless configured:
// `plugins["google-workspace"].agentScope = { enabled, deny: { files, trackerSources }, allow: { files,
// folders }, roles: { <slug>: { allow, write } }, projects: { <id>: { allow, write } }, revisionGuard }`.
// - deny: files no agent route may touch, and by default the task tracker spreadsheets of the tracker-queue
//   plugin (the queue's own consumer keeps its access: intake and reporting stay with the Portal);
// - allow: when any allow list applies to the route, a file must be listed or lie under a listed folder;
// - task: a verified route may also open the Google files its own task links to (the card's title, body and
//   acceptance criteria), so a task reaches its inputs without widening its role or project;
// - write: products a role may write, narrowed by the project entry; unverified callers never write;
// - revisionGuard: an authorized write names the revision it was based on (`expectedRevision`), is refused
//   on a newer revision, and is read back after it ran.
// - The metadata and download tools reach only the files the task links to, whatever the lists allow and also with the
//   scope off, in every verified run and chat except MAIN, audits and consultations. A link counts by its source
//   (linked-files.js).
// A working role (every stage run except those three) is held tighter: denied files stay denied while the scope is off,
// and an enabled scope with nothing in its lists refuses every file, search and list.
// The product permission (`permissions.agents`) stays the ceiling: the scope only narrows it.

// The task tracker ids come from the same reader Agent Pool's run guard denies them with.
export { trackerSpreadsheetIds } from '../../../packages/agent-pool-mcp/src/runner/agent-access.js';
export { googleIdsIn } from './google-links.js';
import { taskScopeOf } from '../../../packages/agent-pool-mcp/src/runner/agent-access.js';
import { linkedIds, trustedLinks } from './linked-files.js';

const FILE_ARGUMENTS = [
  'documentId',
  'spreadsheetId',
  'fileId',
  'folderId',
  'parentId',
];
const MAX_ANCESTRY_DEPTH = 12;
export const EXPECTED_REVISION_ARGUMENT = 'expectedRevision';

// The arguments of the Drive tools a run may use on the files its task links to and on no others. Another argument could
// name a second file, so it refuses the call.
const LINKED_FILE_ARGUMENTS = Object.freeze({
  get_file_metadata: ['fileId', 'excludeContentSnippets'],
  download_file_content: ['fileId', 'exportMimeType'],
});
export const LINKED_FILE_TOOLS = Object.freeze(Object.keys(LINKED_FILE_ARGUMENTS));
const NON_WORKING_STAGES = new Set(['audit', 'consult']);

/**
 * @typedef {object} AgentRoute
 * @property {boolean} verified the caller presented a valid per-task secret
 * @property {string|null} [taskId]
 * @property {string|null} [role] agent slug
 * @property {string|null} [stage]
 * @property {string|null} [projectId]
 * @property {string[]} [taskFiles] Google file and folder ids the route's own task links to
 * @property {string} [schema] `task-scope/v1` when the route is the task's resolved scope (task-scope.js)
 * @property {{files: string[], folders: string[]}} [allow] the resolved scope's allow lists
 * @property {string[]} [write] the resolved scope's write grant
 * @property {string[]} [deny] the resolved scope's denied files
 * @property {boolean} [working] the resolved scope belongs to a working role
 * @property {boolean|null} [linkedOnly] LINKED_FILE_TOOLS reach only `taskFiles`
 * @property {string[]} [unreleasedFiles] linked files without a trusted source
 */

/**
 * Whether a route belongs to a working role: a resolved scope says so itself, a route the hub derived is judged by its stage.
 * @param {AgentRoute|null|undefined} route
 * @returns {boolean}
 */
export function isWorkingRoute(route) {
  if (!route?.verified) return false;
  if (route.schema) return route.working === true;
  return Boolean(route.stage) && !NON_WORKING_STAGES.has(route.stage);
}

/**
 * Whether LINKED_FILE_TOOLS reach only the files the route's task links to. A route without a statement of its own (an
 * older scope, a route the hub derived) is judged by its stage.
 * @param {AgentRoute|null|undefined} route
 * @returns {boolean}
 */
export function isLinkedOnlyRoute(route) {
  if (!route?.verified) return false;
  if (typeof route.linkedOnly === 'boolean') return route.linkedOnly;
  return !NON_WORKING_STAGES.has(route.stage);
}

/**
 * Whether the allow lists of a resolved scope apply. Links that do not count still keep a task without lists from reaching
 * every file.
 * @param {{allow: {files: string[], folders: string[]}, unreleasedFiles?: string[]}} scope
 * @returns {boolean}
 */
export function isRestricted({ allow, unreleasedFiles = [] }) {
  return allow.files.length > 0 || allow.folders.length > 0 || unreleasedFiles.length > 0;
}

/**
 * Why a Google tool is refused for a route whatever file a call names, or null.
 * @param {{product: string, tool: string, readOnly: boolean}} call
 * @param {{enabled: boolean, working: boolean, linkedOnly: boolean, taskFiles: string[], restricted: boolean, write: Set<string>}} access
 * @returns {{reason: string, message: string}|null}
 */
export function googleToolRefusal({ product, tool, readOnly }, { enabled, working, linkedOnly, taskFiles, restricted, write }) {
  if (enabled && !readOnly && !write.has(product)) {
    return {
      reason: 'write_not_granted',
      message: `it writes, and there is no ${product} write grant (agentScope roles and projects)`,
    };
  }
  if (linkedOnly && product === 'drive' && LINKED_FILE_TOOLS.includes(tool) && !taskFiles.length) {
    return {
      reason: 'nothing_linked',
      message: 'it reaches only files linked in the task, and the task links to none',
    };
  }
  if (working && enabled && !restricted) {
    return {
      reason: 'empty_scope',
      message: 'no file or folder is allowed for the role or project, and the task links to none',
    };
  }
  return null;
}

function idList(value) {
  return Array.isArray(value) ? value.map(item => String(item ?? '').trim()).filter(Boolean) : [];
}

function grantOf(entry = {}) {
  return {
    files: idList(entry.allow?.files),
    folders: idList(entry.allow?.folders),
    write: idList(entry.write),
  };
}

/**
 * The scope setting with unknown parts dropped.
 * @param {any} config
 * @param {object} [options]
 * @param {string[]} [options.trackerIds] spreadsheet ids of the configured task trackers
 */
export function normalizeAgentScope(config = {}, { trackerIds = [] } = {}) {
  let deny = new Set(idList(config?.deny?.files));
  if (config?.deny?.trackerSources !== false) {
    for (let id of trackerIds) deny.add(id);
  }
  let byKey = (map) => Object.fromEntries(Object.entries(map && typeof map === 'object' ? map : {})
    .map(([key, entry]) => [
      key,
      grantOf(entry),
    ]));
  return {
    enabled: config?.enabled === true,
    deny,
    allow: grantOf({
      allow: config?.allow,
    }),
    roles: byKey(config?.roles),
    projects: byKey(config?.projects),
    revisionGuard: config?.revisionGuard !== false,
  };
}

/**
 * File ids a tool call names.
 * @param {object} args
 * @returns {string[]}
 */
export function fileIdsOf(args = {}) {
  return FILE_ARGUMENTS.map(name => args?.[name]).filter(id => typeof id === 'string' && id);
}

/**
 * Whether a file is one of the folders or lies under one of them, up to a fixed depth of parents.
 * @param {string} id
 * @param {Set<string>} folders
 * @param {(fileId: string) => Promise<string[]>} parentsOf parent folder ids of a file
 * @returns {Promise<boolean>}
 */
export async function withinFolders(id, folders, parentsOf) {
  if (folders.has(id)) return true;
  let frontier = [id];
  let seen = new Set(frontier);
  for (let depth = 0; depth < MAX_ANCESTRY_DEPTH && frontier.length; depth += 1) {
    let next = [];
    for (let item of frontier) {
      for (let parent of await parentsOf(item)) {
        if (folders.has(parent)) return true;
        if (!seen.has(parent)) {
          seen.add(parent);
          next.push(parent);
        }
      }
    }
    frontier = next;
  }
  return false;
}

/**
 * The scope check for one installation.
 * @param {object} options
 * @param {ReturnType<typeof normalizeAgentScope>} options.scope
 * @param {(fileId: string) => Promise<string[]>} options.parentsOf parent folder ids of a file
 * @param {(fileId: string) => Promise<string|null>} options.revisionOf current revision of a file
 */
export function createAgentScope({ scope, parentsOf, revisionOf }) {
  /** @type {Map<string, Promise<string[]>>} */
  let parentCache = new Map();

  function parents(id) {
    if (!parentCache.has(id)) {
      let value = parentsOf(id).catch(() => []);
      parentCache.set(id, value);
    }
    return parentCache.get(id);
  }

  /**
   * The allow lists and write grant of a route: the defaults, its role and its project.
   * @param {AgentRoute|null} route
   */
  function grant(route) {
    // A task's resolved scope carries its own grant: every route of the task gets the same one.
    if (route?.verified && route.schema && route.allow) {
      return {
        files: new Set(route.allow.files),
        folders: new Set(route.allow.folders),
        write: new Set(route.write ?? []),
        restricted: isRestricted({
          allow: route.allow,
          unreleasedFiles: route.unreleasedFiles,
        }),
      };
    }
    let role = route?.verified && route.role ? scope.roles[route.role] : null;
    let project = route?.verified && route.projectId ? scope.projects[route.projectId] : null;
    let taskFiles = route?.verified ? idList(route.taskFiles) : [];
    let files = new Set([
      ...scope.allow.files,
      ...(role?.files ?? []),
      ...(project?.files ?? []),
      ...taskFiles,
    ]);
    let folders = new Set([
      ...scope.allow.folders,
      ...(role?.folders ?? []),
      ...(project?.folders ?? []),
      ...taskFiles,
    ]);
    let write = new Set((role?.write ?? []).filter(product => !project || project.write.includes(product)));
    return {
      files,
      folders,
      write,
      restricted: files.size > 0 || folders.size > 0,
    };
  }

  async function withinAllow(id, routeGrant) {
    if (!routeGrant.restricted || routeGrant.files.has(id)) return true;
    return withinFolders(id, routeGrant.folders, parents);
  }

  function routeLabel(route) {
    if (!route?.verified) return 'an unverified agent route';
    return `route ${[route.role, route.stage, route.projectId ? `project ${route.projectId}` : null].filter(Boolean).join(' / ')}`;
  }

  return {
    get enabled() {
      return scope.enabled;
    },
    get revisionGuard() {
      return scope.revisionGuard;
    },
    grant,

    /**
     * Whether a route may make this call. Null allows it; otherwise the refusal.
     * @param {object} call
     * @param {string} call.product
     * @param {string} call.tool
     * @param {object} call.args
     * @param {boolean} call.readOnly
     * @param {AgentRoute|null} route
     * @returns {Promise<{ reason: string, message: string } | null>}
     */
    async authorize({ product, tool, args, readOnly }, route) {
      let working = isWorkingRoute(route);
      let linkedOnly = isLinkedOnlyRoute(route);
      let onlyLinked = linkedOnly && product === 'drive' && LINKED_FILE_TOOLS.includes(tool);
      if (!scope.enabled && !working && !onlyLinked) return null;
      let ids = fileIdsOf(args);
      let denied = ids.find(id => scope.deny.has(id) || route?.deny?.includes(id));
      if (denied) {
        return {
          reason: 'file_denied',
          message: `Google ${product} ${tool} on ${denied} is refused for ${routeLabel(route)}: this file is outside every agent route (task trackers are read and written only by the Portal's intake and reporting path).`,
        };
      }
      let routeGrant = grant(route);
      let taskFiles = idList(route?.taskFiles);
      let refusal = googleToolRefusal({
        product,
        tool,
        readOnly,
      }, {
        enabled: scope.enabled,
        working,
        linkedOnly,
        taskFiles,
        restricted: routeGrant.restricted,
        write: routeGrant.write,
      });
      if (refusal) {
        return {
          reason: refusal.reason,
          message: `Google ${product} ${tool} is refused for ${routeLabel(route)}: ${refusal.message}.`,
        };
      }
      if (onlyLinked) {
        let unknown = Object.keys(args ?? {}).find(name => !LINKED_FILE_ARGUMENTS[tool].includes(name));
        if (unknown) {
          return {
            reason: 'unknown_argument',
            message: `Google ${product} ${tool} is refused for ${routeLabel(route)}: it takes only ${LINKED_FILE_ARGUMENTS[tool].join(', ')}, not ${unknown}.`,
          };
        }
        let unlinked = ids.find(id => !taskFiles.includes(id));
        if (ids.length && !unlinked) return null;
        return {
          reason: 'not_linked',
          message: `Google ${product} ${tool}${unlinked ? ` on ${unlinked}` : ''} is refused for ${routeLabel(route)}: it reaches only files linked in the task.`,
        };
      }
      if (!scope.enabled) return null;
      for (let id of ids) {
        if (!await withinAllow(id, routeGrant)) {
          return {
            reason: 'outside_scope',
            message: `Google ${product} ${tool} on ${id} is refused for ${routeLabel(route)}: the file is outside its allowed files and folders.`,
          };
        }
      }
      return null;
    },

    /**
     * A list or search result without the files the route may not see. Files are judged by their id and
     * direct parents as the result reports them, without further requests.
     * @param {any} value parsed tool result
     * @param {AgentRoute|null} route
     * @returns {{ value: any, removed: number }}
     */
    filterListing(value, route) {
      if (!scope.enabled && !isWorkingRoute(route)) {
        return {
          value,
          removed: 0,
        };
      }
      let routeGrant = grant(route);
      let removed = 0;
      let visible = (item) => {
        let id = typeof item?.id === 'string' ? item.id : null;
        if (!id) return true;
        if (scope.deny.has(id) || route?.deny?.includes(id)) return false;
        if (!scope.enabled || !routeGrant.restricted || routeGrant.files.has(id)) return true;
        let itemParents = [
          ...idList(item.parents),
          ...idList([item.parentId]),
        ];
        return itemParents.some(parent => routeGrant.folders.has(parent));
      };
      let walk = (node) => {
        if (Array.isArray(node)) {
          let kept = node.filter((item) => {
            let keep = visible(item);
            if (!keep) removed += 1;
            return keep;
          });
          return kept.map(walk);
        }
        if (node && typeof node === 'object') {
          return Object.fromEntries(Object.entries(node).map(([key, item]) => [
            key,
            walk(item),
          ]));
        }
        return node;
      };
      return {
        value: walk(value),
        removed,
      };
    },

    /**
     * The revision check before an authorized write. Null lets it run.
     * @param {string} fileId
     * @param {string|undefined} expected
     * @returns {Promise<{ reason: string, message: string, current: string|null } | null>}
     */
    async checkRevision(fileId, expected) {
      let current = await revisionOf(fileId);
      if (!expected) {
        return {
          reason: 'revision_required',
          current,
          message: `A write to ${fileId} must name the revision it is based on: read the file, then call again with ${EXPECTED_REVISION_ARGUMENT}: "${current}".`,
        };
      }
      if (String(expected) !== String(current)) {
        return {
          reason: 'stale_revision',
          current,
          message: `${fileId} changed since revision ${expected} (now ${current}): read it again and base the edit on the current text.`,
        };
      }
      return null;
    },

    revisionOf,
  };
}

/**
 * The route of a hub caller from its verified binding: the agent slug the task was started as, the stage
 * and project of the Portal task and workflow run it belongs to, and the Google files its card links to.
 * A binding that carries the task's resolved scope (task-scope.js) returns that scope. Without a binding the
 * caller is unverified (least privilege).
 * @param {object} context `{ verifiedSlug, verifiedTaskId, verifiedScope }` from the hub session
 * @param {{ get: (path: string) => any }|null} stateGraph
 * @returns {AgentRoute}
 */
export function callerRoute(context = {}, stateGraph = null) {
  let role = context?.verifiedSlug ?? null;
  let taskId = context?.verifiedTaskId ?? null;
  // The scope the task was resolved with at intake, carried by its per-task secret.
  let resolved = role ? taskScopeOf(context?.verifiedScope) : null;
  if (resolved) {
    return {
      ...resolved,
      verified: true,
      taskId,
      role: resolved.role ?? role,
    };
  }
  if (!role) {
    return {
      verified: false,
      taskId: null,
      role: null,
      stage: null,
      projectId: null,
      taskFiles: [],
    };
  }
  let task = taskId ? stateGraph?.get?.(`tasks/${taskId}`) ?? null : null;
  let run = task?.workflowRunId ? stateGraph?.get?.(`workflowRuns/${task.workflowRunId}`) ?? null : null;
  let card = task?.workflowCardId ? stateGraph?.get?.(`workflowCards/${task.workflowCardId}`) ?? null : null;
  let stage = run?.routing?.stage ?? task?.preparation?.stage ?? null;
  return {
    verified: true,
    taskId,
    role,
    stage,
    projectId: task?.projectId ?? null,
    taskFiles: NON_WORKING_STAGES.has(stage) ? linkedIds(card) : trustedLinks(card, id => stateGraph.get(`workflowCards/${id}`)),
  };
}
