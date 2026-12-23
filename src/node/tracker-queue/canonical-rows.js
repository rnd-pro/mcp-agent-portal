import { isMirrorTaskId } from './mirror-rows.js';

/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */

/**
 * One row per stable task id: the row this installation claimed, else a claimed row, else a finished row
 * (a re-published copy of a finished task stays a duplicate), else the first. Rows left out are recorded as duplicates.
 * The Portal's own mirror rows are never tasks.
 * @param {object} input
 * @param {TrackerTask[]} input.tasks
 * @param {(task: TrackerTask) => boolean} input.assignedHere
 * @param {{ get: (taskId: string) => { rowKey?: string } | undefined }} input.journal
 * @param {Set<string>} input.skipStatuses
 * @param {{ skipped: Array<object> }} input.result
 * @returns {TrackerTask[]}
 */
export function canonicalTasks({ tasks, assignedHere, journal, skipStatuses, result }) {
  let groups = new Map();
  for (let task of tasks.filter(assignedHere)) {
    if (isMirrorTaskId(task.taskId)) {
      result.skipped.push({
        taskId: task.taskId,
        rowKey: task.rowKey,
        reason: 'portal_mirror_row',
      });
      continue;
    }
    if (!groups.has(task.taskId)) groups.set(task.taskId, []);
    groups.get(task.taskId).push(task);
  }
  let canonical = [];
  for (let [taskId, group] of groups) {
    let entry = journal.get(taskId);
    let chosen = group.find(task => task.rowKey === entry?.rowKey)
      ?? group.find(task => task.claim)
      ?? group.find(task => skipStatuses.has(task.status.toLowerCase()))
      ?? group[0];
    for (let task of group) {
      if (task === chosen) continue;
      result.skipped.push({
        taskId,
        rowKey: task.rowKey,
        reason: 'duplicate',
        duplicateOf: chosen.rowKey,
      });
    }
    canonical.push(chosen);
  }
  return canonical;
}
