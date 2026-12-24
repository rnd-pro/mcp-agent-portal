// The one rule for a stop an identified agent run asks for, on every path that ends in a cancel, finish or suspend of a
// task. MAIN stops every task. Another run stops the tasks of its own project and the tasks its chat or its own run
// delegated. Everything it cannot prove is refused. The owner page, local tools, unidentified callers and the stops of
// the server itself (no caller) are not limited here.
import { callerRoute } from '../google-workspace/agent-scope.js';
import { journalOrLog } from './caller-audit.js';
import { recordIdOf } from './caller-actions.js';
import { CALLER_TYPE } from './principal.js';

const CHAT_PATH_LIMIT = 20;

const STOP_MESSAGE = 'You may stop only tasks of your own project and tasks you delegated. Name the task in your answer; MAIN or the owner can stop it.';
// A turn in the chat of MAIN that the board did not start, such as an answer to the owner in that chat.
const NO_MAIN_TURN_MESSAGE = 'This turn runs in the chat of MAIN, but no live turn of MAIN on the board belongs to it, so it may stop only tasks it or this chat delegated. Name the task in your answer; the owner or a board turn of MAIN can stop it.';

/** Agent Pool tools that stop one task. */
const STOP_TOOLS = new Set(['cancel_task', 'finish_task', 'suspend_task']);

/**
 * @param {unknown} serverName
 * @param {unknown} toolName
 * @returns {boolean}
 */
export function isTaskStopTool(serverName, toolName) {
  return serverName === 'agent-pool' && STOP_TOOLS.has(String(toolName));
}

function callerOf(context) {
  return context?.freshCaller?.() ?? context?.caller ?? null;
}

function limited(caller) {
  return caller?.type === CALLER_TYPE.AGENT_RUN && !caller.main;
}

function taskOf(sg, taskId) {
  let tasks = sg.get('tasks') ?? {};
  return typeof taskId === 'string' && Object.hasOwn(tasks, taskId) ? tasks[taskId] : null;
}

/** The task and the tasks it was delegated from, nearest first. */
function delegationChain(sg, taskId) {
  let chain = new Map();
  for (let id = taskId, task; (task = taskOf(sg, id)) && !chain.has(id); id = task.delegatedBy ?? task.parentId) {
    chain.set(id, task);
  }
  return chain;
}

// Only the project the task record holds: an agent can change the project of a card and of a chat.
function projectOf(task) {
  return task.projectId ?? task.delegation?.projectId ?? null;
}

/**
 * The project of the calling run. A run another agent run delegated has at most the proven project of that run,
 * whatever chat it was put into.
 */
function ownProject(sg, context, caller) {
  let task = taskOf(sg, caller.taskId);
  if (task?.delegation && !task.delegation.main) return task.delegation.verified ? task.delegation.projectId : null;
  return callerRoute(context, sg).projectId ?? task?.projectId ?? null;
}

/**
 * Whether the calling run is a later turn of a chat that delegated the task. A turn another agent run started counts
 * only when the same chats started the delegating turn, so a foreign run cannot use the chat it writes to.
 */
function delegatedByChatOf(callerTask, task) {
  let path = task.delegation?.chatIds ?? [];
  let chatId = callerTask?.chatId;
  if (!chatId || !path.includes(chatId)) return false;
  let above = callerTask.delegation;
  if (!above || above.main) return true;
  return path.slice(path.indexOf(chatId) + 1).join('\n') === above.chatIds.join('\n');
}

/**
 * Why the caller may not stop a task, or null.
 * @param {any} sg state graph
 * @param {any} context verified context of the call
 * @param {unknown} taskId
 * @returns {string|null} reason code
 */
function taskStopRefusal(sg, context, taskId) {
  let caller = callerOf(context);
  if (!limited(caller)) return null;
  let chain = delegationChain(sg, taskId);
  if (!chain.size) return 'unknown_task';
  if (caller.taskId && chain.has(caller.taskId)) return null;
  let callerTask = taskOf(sg, caller.taskId);
  let tasks = [...chain.values()];
  if (tasks.some(task => delegatedByChatOf(callerTask, task))) return null;
  let project = tasks.map(projectOf).find(Boolean);
  if (!project) return 'unknown_project';
  return ownProject(sg, context, caller) === project ? null : 'other_project';
}

/**
 * Why the caller may not stop the open runs of a card, or null. The task records of the runs decide; the card decides
 * only when none of them has a record. A card without an open run has nothing to stop.
 * @param {any} sg state graph
 * @param {any} context verified context of the call
 * @param {any} card
 * @param {any[]} openRuns the runs of the card that have not ended
 * @returns {string|null} reason code
 */
export function cardStopRefusal(sg, context, card, openRuns) {
  let caller = callerOf(context);
  if (!limited(caller) || !openRuns.length) return null;
  let taskIds = openRuns.flatMap(run => run.taskIds ?? []).filter(taskId => taskOf(sg, taskId));
  if (taskIds.length) return taskIds.map(taskId => taskStopRefusal(sg, context, taskId)).find(Boolean) ?? null;
  if (!card.projectId) return 'unknown_project';
  return ownProject(sg, context, caller) === card.projectId ? null : 'other_project';
}

/**
 * The tasks of a card control the caller may stop. A card also names tasks in fields an agent can edit; those outside
 * its scope are left running.
 * @param {any} sg state graph
 * @param {any} context verified context of the call
 * @param {string[]} taskIds
 * @returns {string[]}
 */
export function stoppableTasks(sg, context, taskIds) {
  return taskIds.filter(taskId => !taskStopRefusal(sg, context, taskId));
}

function stopMessage(sg, context) {
  let chatId = taskOf(sg, callerOf(context)?.taskId)?.chatId;
  return chatId && chatId === sg.get('orchestrationMain')?.chatId ? NO_MAIN_TURN_MESSAGE : STOP_MESSAGE;
}

function journalFor(sg, context, target, action = 'task.stop') {
  let caller = callerOf(context);
  return (result, reason = null) => {
    if (caller?.type === CALLER_TYPE.AGENT_RUN) journalOrLog(sg, { caller, action, target, result, reason });
  };
}

/**
 * Refuse a stop and journal it, or return null.
 * @param {{sg: any, context: any, target: string, reason: string|null}} input
 * @returns {string|null} message for the caller
 */
export function refuseStop({ sg, context, target, reason }) {
  if (!reason) return null;
  journalFor(sg, context, target)('refused', reason);
  return stopMessage(sg, context);
}

/**
 * Run a stop the rule decided on. Every stop an identified agent run asks for leaves one journal row.
 * @template T
 * @param {{sg: any, context: any, target: string, reason: string|null}} input
 * @param {() => Promise<T>} work the stop itself, awaited only when allowed
 * @returns {Promise<{refusal: string|null, result: T|null}>}
 */
export async function guardStop(input, work) {
  let refusal = refuseStop(input);
  if (refusal) return { refusal, result: null };
  let journal = journalFor(input.sg, input.context, input.target);
  let result;
  try {
    result = await work();
  } catch (error) {
    journal('failed', 'exception');
    throw error;
  }
  let failed = result?.isError || result?.ok === false;
  journal(failed ? 'failed' : 'accepted', failed ? 'tool_error' : null);
  return { refusal: null, result };
}

/**
 * Stop one task under the rule.
 * @template T
 * @param {{sg: any, context: any, taskId: unknown}} input
 * @param {() => Promise<T>} work
 * @returns {Promise<{refusal: string|null, result: T|null}>}
 */
export function guardTaskStop({ sg, context, taskId }, work) {
  return guardStop({
    sg,
    context,
    target: `task:${recordIdOf(taskId, '?')}`,
    reason: taskStopRefusal(sg, context, taskId),
  }, work);
}

/**
 * Record on a delegated task who delegated it: the run, its project and the path of its chats. The record outlives the
 * task of the delegating run. Agents cannot write `tasks`. Without a proven project the one of the task's chat is
 * stored, for the stop of this task only; it gives the task itself no project. A verified task whose caller is not
 * classified as an agent run leaves its id only.
 * @param {any} sg state graph
 * @param {any} context verified context of the delegating call
 * @param {{taskId: string, chatId: string|null}} started
 * @returns {void}
 */
export function recordDelegation(sg, context, { taskId, chatId }) {
  let caller = callerOf(context);
  let delegatedBy = context?.verifiedTaskId ?? caller?.taskId;
  if (!delegatedBy) return;
  if (caller?.type !== CALLER_TYPE.AGENT_RUN) {
    sg.merge(`tasks/${taskId}`, { delegatedBy }, 'mcp');
    return;
  }
  let delegating = taskOf(sg, delegatedBy);
  let project = ownProject(sg, context, caller);
  sg.merge(`tasks/${taskId}`, {
    delegatedBy,
    delegation: {
      main: caller.main === true,
      projectId: project ?? sg.get(`chats/${chatId}`)?.projectId ?? null,
      verified: Boolean(project),
      chatIds: [delegating?.chatId, ...(delegating?.delegation?.chatIds ?? [])].filter(Boolean).slice(0, CHAT_PATH_LIMIT),
    },
  }, 'mcp');
}

/**
 * Refuse a run that links a task to a chat the task does not run in, or unlinks a task it may not stop.
 * @param {{sg: any, context: any, chatId: string, taskId: unknown}} input an empty taskId unlinks
 * @returns {string|null} message for the caller
 */
export function taskLinkRefusal({ sg, context, chatId, taskId }) {
  if (!limited(callerOf(context))) return null;
  let linked = sg.getChat(chatId)?.pendingTaskId ?? null;
  if ((taskId || null) === linked) return null;
  let allowed = taskId ? taskOf(sg, taskId)?.chatId === chatId : !taskStopRefusal(sg, context, linked);
  if (allowed) return null;
  journalFor(sg, context, `chat:${recordIdOf(chatId, '?')}`, 'chat.task_link')('refused', taskId ? 'foreign_chat' : 'foreign_task');
  return 'You may not change the running task of this chat.';
}
