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
// - The metadata and download tools reach only linked files whose link has a trusted source (linked-files.js), whatever
//   the lists allow and also with the scope off, in every verified run and chat except MAIN, audits and consultations.
//   A folder with such a link counts for the files directly inside it (linked-folders.js) once its source is recorded. Where
//   a file lies is read again at each call, because it can be moved.
// A working role (every stage run except those three) is held tighter: denied files stay denied while the scope is off,
// an enabled scope with nothing in its lists refuses every file, search and list, and a folder linked in the task
// counts for reading by the same rule as for metadata and download. Only the configured folders reach deeper. An argument
// that could name a file unseen refuses the call (tool-arguments.js).
// The product permission (`permissions.agents`) stays the ceiling: the scope only narrows it.

// The task tracker ids come from the same reader Agent Pool's run guard denies them with.
export { trackerSpreadsheetIds } from '../../../packages/agent-pool-mcp/src/runner/agent-access.js';
export { googleIdsIn } from './google-links.js';
export { normalizeAgentScope } from './scope-setting.js';
import { taskScopeOf } from '../../../packages/agent-pool-mcp/src/runner/agent-access.js';
import { withinFolders } from './folder-ancestry.js';
import { idList, isLinkedFileTool, LINKED_FILE_ARGUMENTS, linkedIds, sourcedFolders, trustedLinks } from './linked-files.js';
import {
  filesInside,
  FOLDER_REFUSALS,
  insideRefusal,
  isFolderListing,
  LINKED_FOLDER_ARGUMENTS,
  linkedFolderRefusal,
  readsContent,
} from './linked-folders.js';
import { argumentRefusal, fileIdsOf, hiddenFileRefusal } from './tool-arguments.js';

export const EXPECTED_REVISION_ARGUMENT = 'expectedRevision';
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
 * @property {boolean|null} [linkedOnly] LINKED_FILE_TOOLS reach only `releasedFiles` and the files directly inside `releasedFolders`
 * @property {string[]} [releasedFiles] the `taskFiles` whose link has a trusted source
 * @property {string[]} [releasedFolders] the folders among them whose trusted source is recorded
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
 * Whether LINKED_FILE_TOOLS reach only what the links of the route's task release. A route without a statement of its own (an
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
 * Whether the allow lists of a resolved scope apply.
 * @param {{allow: {files: string[], folders: string[]}}} scope
 * @returns {boolean}
 */
export function isRestricted({ allow }) {
  return allow.files.length > 0 || allow.folders.length > 0;
}

/**
 * Why a Google tool is refused for a route whatever file a call names, or null.
 * @param {{product: string, tool: string, readOnly: boolean}} call
 * @param {{enabled: boolean, working: boolean, linkedOnly: boolean, releasedFiles: string[], releasedFolders: string[], restricted: boolean, write: Set<string>}} access
 * @returns {{reason: string, message: string}|null}
 */
export function googleToolRefusal({ product, tool, readOnly }, { enabled, working, linkedOnly, releasedFiles, releasedFolders, restricted, write }) {
  if (enabled && !readOnly && !write.has(product)) {
    return {
      reason: 'write_not_granted',
      message: `it writes, and there is no ${product} write grant (agentScope roles and projects)`,
    };
  }
  let listsFolder = isFolderListing(product, tool);
  if (listsFolder && !linkedOnly) {
    return {
      reason: 'linked_only_tool',
      message: 'it is for runs that are held to the links of their task; use the Drive search',
    };
  }
  if (listsFolder && !releasedFolders.length) {
    return {
      reason: 'nothing_linked',
      message: `the task links no folder whose source is recorded, and ${FOLDER_REFUSALS.not_listed}`,
    };
  }
  if (linkedOnly && isLinkedFileTool(product, tool) && !releasedFiles.length) {
    return {
      reason: 'nothing_linked',
      message: 'it reaches only files linked in the task by a trusted source, and there is none',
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

/**
 * The scope check for one installation.
 * @param {object} options
 * @param {ReturnType<typeof import('./scope-setting.js').normalizeAgentScope>} options.scope
 * @param {(fileId: string) => Promise<string[]>} options.parentsOf parent folder ids of a file
 * @param {import('./linked-folders.js').FileReader} [options.fileOf] without it no linked folder releases a file
 * @param {(fileId: string) => Promise<string|null>} options.revisionOf current revision of a file
 */
export function createAgentScope({ scope, parentsOf, fileOf = async () => ({}), revisionOf }) {
  /** @type {Map<string, Promise<string[]>>} */
  let parentCache = new Map();

  function parents(id) {
    if (!parentCache.has(id)) {
      let value = parentsOf(id).catch(() => []);
      parentCache.set(id, value);
    }
    return parentCache.get(id);
  }

  function isDenied(id, route) {
    return scope.deny.has(id) || Boolean(route?.deny?.includes(id));
  }

  function configuredLists(route) {
    let role = route?.verified && route.role ? scope.roles[route.role] : null;
    let project = route?.verified && route.projectId ? scope.projects[route.projectId] : null;
    return {
      role,
      project,
      files: [
        ...scope.allow.files,
        ...(role?.files ?? []),
        ...(project?.files ?? []),
      ],
      folders: [
        ...scope.allow.folders,
        ...(role?.folders ?? []),
        ...(project?.folders ?? []),
      ],
    };
  }

  /**
   * What only the links of a working role's task give, and the grant without it: a task scope holds both in one list.
   * @param {AgentRoute|null} route
   */
  function splitGrant(route) {
    let all = grant(route);
    let configured = configuredLists(route);
    let linked = isWorkingRoute(route) ? idList(route.taskFiles) : [];
    let taskFiles = new Set(linked.filter(id => !configured.files.includes(id)));
    let taskFolders = new Set(linked.filter(id => !configured.folders.includes(id)));
    return {
      taskFiles,
      taskFolders,
      configured: {
        ...all,
        files: new Set([...all.files].filter(id => !taskFiles.has(id))),
        folders: new Set([...all.folders].filter(id => !taskFolders.has(id))),
      },
    };
  }

  // Why a working role may not use a file, or null. The own link of a file or its direct folder is asked before the
  // configured folders, whose depth can take many requests. A folder that the lists hold keeps what they give.
  async function workingRefusal(id, call, { taskFiles, configured, releasedFolders }) {
    let reads = readsContent(call.product, call.tool);
    if (configured.files.has(id) || (reads && taskFiles.has(id))) return null;
    let inside = reads ? await insideRefusal(id, releasedFolders, fileOf) : 'elsewhere';
    if (!inside || await withinAllow(id, configured)) return null;
    return taskFiles.has(id) ? linkedFolderRefusal(id, call, fileOf) : inside;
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
        restricted: isRestricted(route),
      };
    }
    let { role, project, ...configured } = configuredLists(route);
    let taskFiles = route?.verified ? idList(route.taskFiles) : [];
    let files = new Set([
      ...configured.files,
      ...taskFiles,
    ]);
    let folders = new Set([
      ...configured.folders,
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
    return routeGrant.folders.size > 0 && withinFolders(id, routeGrant.folders, parents);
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
      let refuse = (reason, id, message) => ({
        reason,
        message: `Google ${product} ${tool}${id ? ` on ${id}` : ''} is refused for ${routeLabel(route)}: ${message}.`,
      });
      let working = isWorkingRoute(route);
      let linkedOnly = isLinkedOnlyRoute(route);
      let listsFolder = isFolderListing(product, tool);
      let onlyLinked = listsFolder || (linkedOnly && isLinkedFileTool(product, tool));
      if (!scope.enabled && !working && !onlyLinked) return null;
      let ids = fileIdsOf(args);
      let denied = ids.find(id => isDenied(id, route));
      if (denied) {
        return refuse('file_denied', denied, 'this file is outside every agent route (task trackers are read and written only by the Portal\'s intake and reporting path)');
      }
      let routeGrant = grant(route);
      let releasedFiles = idList(route?.releasedFiles).filter(id => !isDenied(id, route));
      let releasedFolders = idList(route?.releasedFolders).filter(id => releasedFiles.includes(id));
      let refusal = googleToolRefusal({
        product,
        tool,
        readOnly,
      }, {
        enabled: scope.enabled,
        working,
        linkedOnly,
        releasedFiles,
        releasedFolders,
        restricted: routeGrant.restricted,
        write: routeGrant.write,
      });
      if (refusal) return refuse(refusal.reason, null, refusal.message);
      if (onlyLinked) {
        let accepted = listsFolder ? LINKED_FOLDER_ARGUMENTS : LINKED_FILE_ARGUMENTS[tool];
        let unknown = Object.keys(args ?? {}).find(name => !accepted.includes(name));
        if (unknown) return refuse('unknown_argument', null, `it takes only ${accepted.join(', ')}, not ${unknown}`);
        if (listsFolder) {
          return releasedFolders.includes(args.folderId) ? null : refuse('not_linked', ids[0], FOLDER_REFUSALS.not_listed);
        }
        if (!ids.length) return refuse('not_linked', null, 'it reaches only files linked in the task by a trusted source');
        for (let id of ids.filter(item => !releasedFiles.includes(item))) {
          let reason = await insideRefusal(id, releasedFolders, fileOf);
          if (reason === 'elsewhere') return refuse('not_linked', id, `it reaches only files linked in the task by a trusted source. ${FOLDER_REFUSALS.elsewhere}`);
          if (reason) return refuse(reason, id, FOLDER_REFUSALS[reason]);
        }
        return null;
      }
      if (!scope.enabled) return null;
      let split = working ? { ...splitGrant(route), releasedFolders } : null;
      for (let id of ids) {
        let reason = 'elsewhere';
        if (split) reason = await workingRefusal(id, { product, tool, args, readOnly }, split);
        else if (await withinAllow(id, routeGrant)) reason = null;
        if (reason === 'elsewhere') return refuse('outside_scope', id, `the file is outside its allowed files and folders${split && readOnly ? `. ${FOLDER_REFUSALS.elsewhere}` : ''}`);
        if (reason) return refuse(reason, id, FOLDER_REFUSALS[reason]);
      }
      return null;
    },

    /**
     * Why a call names something the check of its files cannot see, or null. With the scope off no argument is checked.
     * @param {{product: string, tool: string, args: Record<string, any>, schema: any}} call
     * @param {AgentRoute|null} route
     * @returns {{ reason: string, message: string } | null}
     */
    argumentRefusal({ product, tool, args, schema }, route) {
      if (!scope.enabled) return null;
      let refusal = isWorkingRoute(route) ? argumentRefusal(args, schema) : hiddenFileRefusal(args, schema);
      return refusal && {
        reason: refusal.reason,
        message: `Google ${product} ${tool} is refused for ${routeLabel(route)}: ${refusal.message}.`,
      };
    },

    /**
     * The files of a Drive search that lie directly inside a linked folder, without the denied ones.
     * @param {any} items
     * @param {string} folderId
     * @param {AgentRoute|null} route
     */
    filesInside(items, folderId, route) {
      return filesInside(items, folderId, id => isDenied(id, route));
    },

    /**
     * A list or search result without the files the route may not see. Files are judged by their id and
     * direct parents as the result reports them, without further requests for them. For a working role a folder
     * linked in the task shows nothing here (`filesInside` lists it), unless it lies under a configured one.
     * @param {any} value parsed tool result
     * @param {AgentRoute|null} route
     * @returns {Promise<{ value: any, removed: number }>}
     */
    async filterListing(value, route) {
      if (!scope.enabled && !isWorkingRoute(route)) {
        return {
          value,
          removed: 0,
        };
      }
      let routeGrant = grant(route);
      let { taskFolders, configured } = splitGrant(route);
      let hidden = new Set();
      let text = JSON.stringify(value);
      for (let id of taskFolders) {
        if (text.includes(id) && !await withinAllow(id, configured)) hidden.add(id);
      }
      let removed = 0;
      let visible = (item) => {
        let id = typeof item?.id === 'string' ? item.id : null;
        if (!id) return true;
        if (isDenied(id, route)) return false;
        if (!scope.enabled || !routeGrant.restricted || routeGrant.files.has(id)) return true;
        let itemParents = [
          ...idList(item.parents),
          ...idList([item.parentId]),
        ];
        return itemParents.some(parent => routeGrant.folders.has(parent) && !hidden.has(parent));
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
    let own = resolved.workItemId ? stateGraph?.get?.(`workflowCards/${resolved.workItemId}`) : null;
    return {
      ...resolved,
      releasedFolders: sourcedFolders(own),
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
  return {
    verified: true,
    taskId,
    role,
    stage: run?.routing?.stage ?? task?.preparation?.stage ?? null,
    projectId: task?.projectId ?? null,
    taskFiles: linkedIds(card),
    releasedFiles: trustedLinks(card, id => stateGraph.get(`workflowCards/${id}`)),
    releasedFolders: sourcedFolders(card),
  };
}
