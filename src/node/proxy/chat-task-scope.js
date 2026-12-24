import { callerRoute } from '../google-workspace/agent-scope.js';
import { taskBinding } from '../runtime-snapshot/task-binding.js';
import { journalOrLog } from '../server/caller-audit.js';
import { recordIdOf } from '../server/caller-actions.js';
import { CALLER_TYPE } from '../server/principal.js';

/**
 * The task and the tasks it was delegated from, nearest first. Agents cannot write these records.
 * @param {any} sg state graph
 * @param {unknown} taskId
 * @returns {string[]}
 */
function delegationChain(sg, taskId) {
  let tasks = sg.get('tasks') ?? {};
  let chain = new Set();
  let id = taskId;
  while (typeof id === 'string' && Object.hasOwn(tasks, id) && !chain.has(id)) {
    chain.add(id);
    id = tasks[id].delegatedBy ?? tasks[id].parentId;
  }
  return [...chain];
}

function projectOf(sg, taskId) {
  let binding = taskBinding(sg)(taskId);
  return binding?.projectId ?? (binding?.cardId ? sg.get(`workflowCards/${binding.cardId}`)?.projectId : null) ?? null;
}

/**
 * Why an identified agent run may not stop a task, or null. MAIN stops every task. Another run stops the tasks of its
 * own project and those it delegated itself; a task whose project is unknown is refused. The project of a chat does
 * not count, because an agent can change it. The owner page, local tools and unidentified callers are not limited here.
 * @param {any} sg state graph
 * @param {any} context verified tool context of the call
 * @param {any} caller
 * @param {unknown} taskId
 * @returns {string|null} reason code
 */
function stopRefusal(sg, context, caller, taskId) {
  if (caller?.type !== CALLER_TYPE.AGENT_RUN || caller.main) return null;
  let chain = delegationChain(sg, taskId);
  if (!chain.length) return 'unknown_task';
  if (caller.taskId && chain.includes(caller.taskId)) return null;
  let own = callerRoute(context, sg).projectId ?? projectOf(sg, caller.taskId);
  let project = chain.map(id => projectOf(sg, id)).find(Boolean) ?? null;
  if (!project) return 'unknown_project';
  return own && own === project ? null : 'other_project';
}

/**
 * Stop a task under the scope rule. Every stop an identified agent run asks for leaves one journal row.
 * @param {object} input
 * @param {any} input.sg state graph
 * @param {any} input.context verified tool context of the call
 * @param {unknown} input.taskId
 * @param {() => Promise<any>} work the stop itself, awaited only when allowed
 * @returns {Promise<{refusal: string|null, result: any}>}
 */
export async function guardTaskStop({ sg, context, taskId }, work) {
  let caller = context?.freshCaller?.() ?? context?.caller;
  let journal = (result, reason) => {
    if (caller?.type !== CALLER_TYPE.AGENT_RUN) return;
    journalOrLog(sg, { caller, action: 'task.stop', target: `task:${recordIdOf(taskId, '?')}`, result, reason });
  };
  let reason = stopRefusal(sg, context, caller, taskId);
  if (reason) {
    journal('refused', reason);
    return { refusal: 'You may stop only tasks of your own project and tasks you delegated. Name the task in your answer; MAIN or the owner can stop it.', result: null };
  }
  let result = await work().catch((error) => {
    journal('failed', 'exception');
    throw error;
  });
  journal(result?.isError ? 'failed' : 'accepted', result?.isError ? 'tool_error' : null);
  return { refusal: null, result };
}
