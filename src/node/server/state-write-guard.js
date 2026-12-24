// State that an agent run may not write through any state transport: the limits the owner decides (settings), the
// board and runtime records of the workflow (every root starting with `workflow`, including the journal), the records
// that decide which orchestrator is MAIN, the task records that hold a run's verified limits, the run preparations that
// record its scope and grants, what the server knows of a chat's access, and the limit fields of chats. Agents change the board through the board tool instead, and
// chats through their own routes.
const LIMIT_STATE_PATHS = [
  'settings/agentPortal',
  'settings/anthropicGateway',
  'orchestrationMain',
  'projectOrchestrators',
  'tasks',
  'mainRights',
  'runPreparations',
  'chatAccess',
];

const LIMIT_STATE_ROOT_PREFIX = 'workflow';

const CHAT_LIMIT_FIELDS = Object.freeze(['approval_mode', 'resource_group', 'pendingTaskId', 'parentChatId']);

const REPLACING_OPS = new Set(['set', 'replace']);

function stateSegments(path) {
  return String(path ?? '').split('/').filter(Boolean);
}

/**
 * True when the op path is inside the limit path, or is an ancestor of it (a whole-branch write).
 * @param {string|undefined|null} opPath
 * @param {string} limitPath
 * @returns {boolean}
 */
export function touchesLimitPath(opPath, limitPath) {
  let op = stateSegments(opPath);
  let limit = stateSegments(limitPath);
  let shared = Math.min(op.length, limit.length);
  return op.slice(0, shared).every((segment, index) => segment === limit[index]);
}

function holdsChatLimitField(value) {
  return value !== null && typeof value === 'object' && CHAT_LIMIT_FIELDS.some(field => Object.hasOwn(value, field));
}

/**
 * True when a write reaches a chat's limit fields: a limit field and anything below it, a replacement or a removal of a
 * whole chat list or chat, or a merge whose value carries a limit field.
 * @param {{op?: string, path?: string, value?: unknown}} op
 * @returns {boolean}
 */
function touchesChatLimit(op) {
  let segments = stateSegments(op?.path);
  if (segments[0] !== 'chats') return false;
  if (segments.length >= 3) return CHAT_LIMIT_FIELDS.includes(segments[2]);
  if (segments.length === 1) {
    if (REPLACING_OPS.has(op.op) || op.op === 'delete') return true;
    return op.op === 'merge' && Object.values(op.value ?? {}).some(holdsChatLimitField);
  }
  if (REPLACING_OPS.has(op.op)) return true;
  return op.op === 'merge' && holdsChatLimitField(op.value);
}

/**
 * True when any op of a state commit writes limit or workflow state, on any transport.
 * @param {Array<{path?: string}>} ops
 * @returns {boolean}
 */
export function touchesLimitState(ops) {
  return ops.some((op) => {
    let [root] = stateSegments(op?.path);
    if (root?.startsWith(LIMIT_STATE_ROOT_PREFIX)) return true;
    if (LIMIT_STATE_PATHS.some(limit => touchesLimitPath(op?.path, limit))) return true;
    return touchesChatLimit(op);
  });
}
