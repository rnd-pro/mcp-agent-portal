import { isProcessAlive } from '../ops/process.js';

export const TASK_RECORD_TTL_MS = 10 * 60 * 1000;

/**
 * Deletes a finished task's stored record. A soft-timed-out record stays while its worker process lives, since its late
 * result may still arrive; returns false when it was kept.
 * @param {{get: Function, del: Function}} sg
 * @param {string} taskId
 * @param {(pid: number) => boolean} [isAlive]
 * @returns {boolean}
 */
function purgeFinishedTaskRecord(sg, taskId, isAlive = isProcessAlive) {
  let task = sg.get(`tasks/${taskId}`);
  if (!task) return true;
  if (task.softTimeout === true && isAlive(task.pid)) return false;
  try { sg.del(`tasks/${taskId}`, 'task-ttl'); } catch (e) { console.warn(`[TaskNotify] TTL cleanup failed for ${taskId}:`, e.message); }
  return true;
}

/**
 * Purges a finished task's record after the delay, rescheduling while a soft-timed-out record is kept.
 * @param {{get: Function, del: Function}} sg
 * @param {string} taskId
 * @param {number} delayMs
 * @returns {void}
 */
export function scheduleTaskRecordPurge(sg, taskId, delayMs) {
  scheduleUnrefTimer(() => {
    if (!purgeFinishedTaskRecord(sg, taskId)) scheduleTaskRecordPurge(sg, taskId, delayMs);
  }, delayMs);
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
