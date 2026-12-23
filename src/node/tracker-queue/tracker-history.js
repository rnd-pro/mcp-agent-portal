// The tab the owner moves finished rows to. Its task ids and numbers stay taken, so the queue starts nothing while it
// cannot tell which ones they are.
import { taskFromRow } from './tracker-rows.js';

/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */

/**
 * The finished tasks on the history tab. A task whose row was moved back is no longer here and can be reopened.
 * @typedef {{ tasks: TrackerTask[], holderOf: (task: TrackerTask) => TrackerTask|undefined }} TrackerArchive
 */

const PROBLEMS = {
  history_missing: name => `The history tab "${name}" is gone. No task is started until it is back or "historySheet" in the source settings names another tab, or "" for none.`,
  history_unreadable: name => `The history tab "${name}" could not be read or has no task ID column. No task is started until it can be read.`,
};

/**
 * @param {object} context
 * @param {import('./task-sources.js').TrackerTaskSource} context.source
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {import('./row-check.js').RowIdentity} context.identity
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {ReturnType<typeof import('./tracker-alert.js').createTrackerAlert>} context.alert
 */
export function createTrackerHistory({ source, fields, identity, journal, alert }) {
  let toTasks = rows => rows.map(row => taskFromRow(source.id, row, fields));

  /** @returns {TrackerArchive} */
  function archiveOf(tasks) {
    let numberOf = task => String(task.fields[identity.number ?? ''] ?? '').trim().replace(/^#/, '');
    let byId = new Map(tasks.map(task => [task.taskId, task]));
    let byNumber = new Map(tasks.filter(numberOf).map(task => [numberOf(task), task]));
    return {
      tasks,
      holderOf: task => byId.get(task.taskId) ?? byNumber.get(numberOf(task)),
    };
  }

  // A tab nobody configured counts from the first time it was read with a task ID column. Before that a tab of the
  // same name may serve another purpose.
  function problemOf({ state, name, configured, columns }) {
    if (state === 'read' && columns.includes(fields.id)) return null;
    if (state === 'unreadable') return 'history_unreadable';
    if (!configured && !journal.usedHistory(name)) return null;
    return state === 'missing' ? 'history_missing' : 'history_unreadable';
  }

  return {
    /**
     * Read once per poll, in the poll's own request.
     * @returns {Promise<{ tasks: TrackerTask[], archive: TrackerArchive|null, problem: { reason: string, message: string }|null }>}
     *   without an archive nothing may be started
     */
    async read() {
      if (!source.listWithHistory) {
        return {
          tasks: toTasks(await source.listRows()),
          archive: archiveOf([]),
          problem: null,
        };
      }
      let { rows, history } = await source.listWithHistory();
      let reason = problemOf(history);
      if (!reason) for (let known of Object.keys(PROBLEMS)) alert.forget(known);
      let used = !reason && history.columns.includes(fields.id);
      if (used) journal.noteHistory(history.name);
      return {
        tasks: toTasks(rows),
        archive: reason ? null : archiveOf(used ? toTasks(history.rows) : []),
        problem: reason ? {
          reason,
          message: PROBLEMS[reason](history.name),
        } : null,
      };
    },
    /** @param {string} taskId a task this installation runs, with a second row on the history tab */
    reportRunning(taskId) {
      alert('history_conflict', `Task ${taskId} has more than one row on the task and history tabs. The history tab does not end it while that is so. Keep one row.`, taskId);
    },
    /**
     * @param {TrackerTask} task
     * @param {TrackerTask} archived the finished task that holds its id or number
     */
    reportConflict(task, archived) {
      let held = archived.taskId === task.taskId ? 'this task ID' : `its task number, as ${archived.taskId}`;
      alert('history_conflict', `Task ${task.taskId} is not started: the history tab already holds ${held}. Keep the task on one tab only, or give the new row its own ID and number.`, task.taskId);
    },
  };
}
