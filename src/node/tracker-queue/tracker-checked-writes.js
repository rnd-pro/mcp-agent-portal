// The queue's row writes with what follows when a write hit another row or could not be checked: a report, and a
// second look at the next poll before anything is written again.
import { displacedMessage, judgeWrite } from './row-check.js';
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
 * @param {(delivery: any) => Promise<void>|void} context.onDelivered
 */
export function createCheckedWrites({ source, fields, identity, journal, alert, onDelivered }) {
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
      if (error.displaced) alert('write_displaced', error.message, taskId);
      else if (error.code === 'write_unconfirmed') {
        alert('write_unconfirmed', `A write to task ${taskId} (row ${rowKey}) is not confirmed: Google did not answer the check. The next poll looks at the row before anything is written again.`, taskId);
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

  /**
   * Judges an open write by a fresh read of the tab and closes it.
   * @param {OpenWrite} open
   * @param {TrackerTask[]} tasks
   */
  async function settle(open, tasks) {
    let verdict = judgeWrite(open, tasks);
    let message = open.reported ? null : displacedMessage(verdict, open);
    if (message) alert('write_displaced', message, open.taskId);
    if (verdict.landed && open.landed) {
      journal.put(open.landed.entry);
      await onDelivered(open.landed.delivery);
    }
    journal.closeWrite(open.taskId);
    alert.forget('write_unconfirmed', open.taskId);
    return verdict;
  }

  /**
   * @param {TrackerTask[]} tasks
   * @returns {Promise<boolean>} whether a row was written, so `tasks` is out of date
   */
  async function settleAll(tasks) {
    let written = false;
    for (let open of journal.openWrites()) {
      let { landed, own } = await settle(open, tasks);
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
