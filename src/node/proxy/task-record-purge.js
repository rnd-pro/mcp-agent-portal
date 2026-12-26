import { RUNNING_RUN_STATUSES, WORKER_ALIVE, taskWorkerState } from '../workflow-run-liveness.js';

export const TASK_RECORD_TTL_MS = 10 * 60 * 1000;
const FINISHED = new Set(['done', 'completed', 'error', 'failed', 'cancelled', 'lost']);

/** @returns {Set<string>} */
function pendingTasks(sg) {
  let pending = new Set();
  for (let run of Object.values(sg.get('workflowRuns') ?? {})) {
    if (!RUNNING_RUN_STATUSES.has(run?.status)) continue;
    for (let id of run.taskIds ?? []) pending.add(id);
  }
  for (let card of Object.values(sg.get('workflowCards') ?? {})) {
    let op = card?.metadata?.orchestratorWait?.operation;
    if (op?.kind === 'task') pending.add(op.id);
  }
  for (let chat of Object.values(sg.get('chats') ?? {})) {
    if (chat?.pendingTaskId) pending.add(chat.pendingTaskId);
  }
  return pending;
}

/** @returns {boolean} */
function keepTask(task, taskId, pending) {
  return pending.has(taskId) || task.suspended
    || (task.softTimeout === true && taskWorkerState(task) === WORKER_ALIVE);
}

/**
 * @param {{get: Function, del: Function}} sg
 * @param {string} taskId
 * @param {number} completedAt
 * @param {number} [delayMs]
 * @returns {void}
 */
export function scheduleTaskRecordPurge(sg, taskId, completedAt, delayMs = TASK_RECORD_TTL_MS) {
  scheduleUnrefTimer(() => {
    let task = sg.get(`tasks/${taskId}`);
    if (!FINISHED.has(task?.status) || task.completedAt !== completedAt) return;
    if (keepTask(task, taskId, pendingTasks(sg))) {
      scheduleTaskRecordPurge(sg, taskId, completedAt);
      return;
    }
    try {
      sg.del(`tasks/${taskId}`, 'task-ttl');
    } catch (error) {
      console.warn(`[TaskNotify] Failed to expire ${taskId}. Check state ownership.`, error.message);
    }
  }, delayMs);
}

/**
 * Rebuild the cache timers lost on restart before adopting any previously running work.
 * @param {{get: Function, del: Function, commit: Function}} sg
 * @returns {void}
 */
export function restoreTaskRecordPurges(sg) {
  let now = Date.now();
  let pending = pendingTasks(sg);
  let expired = [];
  for (let [id, task] of Object.entries(sg.get('tasks') ?? {})) {
    if (!FINISHED.has(task?.status)) continue;
    let at = task.completedAt;
    if (!Number.isFinite(at) || at <= 0 || at > now) continue;
    let remaining = at + TASK_RECORD_TTL_MS - now;
    if (remaining <= 0 && !keepTask(task, id, pending)) {
      expired.push({ op: 'delete', path: `tasks/${id}` });
    } else {
      scheduleTaskRecordPurge(sg, id, at, remaining > 0 ? remaining : TASK_RECORD_TTL_MS);
    }
  }
  if (expired.length) sg.commit(expired, 'task-ttl');
}

/**
 * Schedules a callback on a timer that does not keep the process alive.
 * @param {() => void} callback
 * @param {number} delayMs
 * @returns {ReturnType<typeof setTimeout>}
 */
export function scheduleUnrefTimer(callback, delayMs) {
  let timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return timer;
}
