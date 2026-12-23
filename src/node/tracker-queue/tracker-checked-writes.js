// The queue's row writes with what follows when a write hit another row or could not be checked: a report, and a
// second look at the next poll before anything is written again.
import { displacedReport, judgeWrite } from './row-check.js';
import { WriteUnconfirmedError } from './task-sources.js';

/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */

/**
 * A write whose outcome waits for the next look at the tab.
 * @typedef {import('./row-check.js').WriteCheck & {
 *   taskId: string,
 *   repeat: boolean,
 *   reported: boolean,
 *   landed?: { entry: import('./queue-journal.js').JournalEntry, delivery: object }
 * }} OpenWrite
 */

/** Nothing more is written for this task in this poll. */
export const RETRY_CODES = new Set([
  'row_changed',
  'write_unconfirmed',
]);

/**
 * @param {object} context
 * @param {import('./task-sources.js').TrackerTaskSource} context.source
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {import('./row-check.js').RowIdentity} context.identity
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {ReturnType<typeof import('./tracker-alert.js').createTrackerAlert>} context.alert
 * @param {(taskId: string, report: import('./row-check.js').DisplacedReport) => void} context.reportDisplaced
 * @param {(delivery: any) => Promise<void>|void} context.onDelivered
 */
export function createCheckedWrites({ source, fields, identity, journal, alert, reportDisplaced, onDelivered }) {
  /**
   * With `repeat` the caller goes on as if the row held the patch, and the next poll writes it unless it is there.
   * Without it the caller gets the error and looks at the row itself. `landed` is recorded once the patch is found.
   * @param {{ taskId: string, rowKey: string }} task
   * @param {Record<string, import('./tracker-rows.js').TrackerCellValue>} patch
   * @param {Record<string, string>} guard
   * @param {{ repeat?: boolean, landed?: OpenWrite['landed'] }} [options]
   */
  async function write({ taskId, rowKey }, patch, guard, { repeat = false, landed } = {}) {
    let open = journal.openWrite(taskId);
    if (open) throw new WriteUnconfirmedError(open);
    try {
      await source.updateRow(rowKey, patch, guard, identity);
    } catch (error) {
      if (error.displaced) reportDisplaced(taskId, error.report);
      else if (error.code === 'write_unconfirmed') {
        console.error(`[tracker-queue] write to task ${taskId} (row ${rowKey}) not confirmed:`, error.cause?.message ?? error.message);
        alert('write_unconfirmed', `A write to task ${taskId} (row ${rowKey}) is not confirmed: Google did not answer the write or its check. The next poll looks at the row before anything is written again.`, taskId);
      }
      if (error.code === 'write_unconfirmed' || (error.displaced && repeat)) {
        journal.holdWrite({
          ...error.check,
          taskId,
          repeat,
          reported: Boolean(error.displaced),
          ...(landed ? { landed } : {}),
        });
        if (repeat) return;
      }
      throw error;
    }
  }

  async function recordLanded({ entry, delivery }, taskId) {
    journal.put(entry);
    try {
      await onDelivered(delivery);
    } catch (error) {
      if (error.code === 'generation_fenced') throw error;
      alert('delivery_not_recorded', `Task ${taskId}: the result is on the row, but recording its delivery failed: ${error.message}`, taskId);
    }
  }

  /**
   * Judges an open write by a fresh read and closes it.
   * @param {OpenWrite} open
   * @param {TrackerTask[]} tasks
   * @param {TrackerTask[]|null} [archived] the history tab, where a row may have gone with the write; null: not readable
   */
  async function settle(open, tasks, archived = []) {
    let verdict = judgeWrite(open, tasks);
    if (!verdict.own) {
      // A result to record waits until its row can be looked up.
      if (!archived && open.landed) return verdict;
      let moved = judgeWrite(open, archived ?? []);
      if (moved.landed) verdict = moved;
    }
    if (open.landed && !verdict.landed && !verdict.own) {
      alert('write_dropped', `Task ${open.taskId}: its row left the task tab before the corrected result was written. The history tab is not written; see the board for the result.`, open.taskId);
    }
    let report = open.reported ? null : displacedReport(verdict, open);
    if (report) reportDisplaced(open.taskId, report);
    if (verdict.landed && open.landed) await recordLanded(open.landed, open.taskId);
    journal.closeWrite(open.taskId);
    alert.forget('write_unconfirmed', open.taskId);
    return verdict;
  }

  /**
   * @param {TrackerTask[]} tasks
   * @param {TrackerTask[]|null} archived
   * @returns {Promise<boolean>} whether a row was written, so `tasks` is out of date
   */
  async function settleAll(tasks, archived) {
    let written = false;
    for (let open of journal.openWrites()) {
      let { landed, own } = await settle(open, tasks, archived);
      if (landed || !open.repeat || !own) continue;
      let names = Object.keys(open.patch);
      let guarded = [fields.id, fields.claim, ...names.filter(name => typeof open.patch[name] === 'string')]
        .filter(name => name && Object.hasOwn(open.held, name));
      try {
        written = true;
        await write({
          taskId: open.taskId,
          rowKey: own.rowKey,
        }, open.patch, Object.fromEntries(guarded.map(name => [name, open.held[name]])), { repeat: true });
      } catch (error) {
        if (error.code !== 'row_changed') {
          journal.holdWrite({
            ...open,
            reported: true,
          });
          throw error;
        }
        alert('write_dropped', `Task ${open.taskId}: the row was changed before a write could be repeated. Not written: ${names.join(', ')}.`, open.taskId);
      }
    }
    return written;
  }

  return {
    write,
    settle,
    settleAll,
  };
}
