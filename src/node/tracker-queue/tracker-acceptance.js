// The owner's acceptance of a result that waited for review, shown on the row. It reads the row and the journal
// only; the card is not involved, so a closed card does not stop it. A failed write is retried by the next poll.
import { acceptancePatch, outcomeOf } from './acceptance-patch.js';
import { DONE_STAGE, CANCELLED_STAGE, REVIEW_WAIT_STAGE } from './owner-stage.js';
import { RETRY_CODES } from './tracker-checked-writes.js';
// A write refused for these reasons would be refused again by the next poll; the poll must stop.
const FATAL_CODES = new Set(['generation_fenced', 'google_auth_required', 'quota_exceeded']);

/**
 * A text for the owner on a finished row. A failed write is left to the next poll.
 * @template T
 * @param {string} what
 * @param {() => Promise<T>} show
 * @returns {Promise<T|'retry'>}
 */
export async function shownOrRetried(what, show) {
  try {
    return await show();
  } catch (error) {
    if (FATAL_CODES.has(error.code)) throw error;
    if (!RETRY_CODES.has(error.code)) {
      console.error(`[tracker-queue] ${what} is not shown on its row yet, the next poll retries: ${error.message}`);
    }
    return 'retry';
  }
}

/**
 * @param {object} context
 * @param {{ stage: string, notification: string, claim: string, lastUpdate: string }} context.fields
 * @param {{ done: string[], cancel: string[] }} context.statusEvents
 * @param {Record<string, string>} context.notifications
 * @param {string} context.owner
 * @param {{ get: (taskId: string) => any, put: (entry: object) => void, openWrite: (taskId: string) => unknown }} context.journal
 * @param {(task: object, patch: object) => Promise<void>} context.writeRow
 * @param {(shown: object) => object} context.snapshotPatch
 * @param {(task: object) => boolean} context.assignedHere
 * @param {() => number} context.now
 * @returns {{ show: (task: object) => Promise<'done'|'retry'|null> }}
 */
export function createAcceptanceDisplay({ fields, statusEvents, notifications, owner, journal, writeRow, snapshotPatch, assignedHere, now }) {
  async function showOnRow(task) {
    let entry = journal.get(task.taskId);
    if (!entry || !['done', 'cancelled'].includes(entry.state) || entry.shown?.stage !== REVIEW_WAIT_STAGE) return null;
    if (!assignedHere(task) || task.claim || journal.openWrite(task.taskId)) return null;
    let outcome = outcomeOf(task.status, statusEvents);
    if (!outcome) return null;
    let patch = acceptancePatch({
      fields,
      notifications,
      owner,
      entry,
      outcome,
      texts: task.fields,
    });
    if (Object.keys(patch).length) {
      await writeRow(task, {
        ...patch,
        ...snapshotPatch({}),
      });
    }
    journal.put({
      ...entry,
      shown: {
        ...entry.shown,
        stage: outcome === 'done' ? DONE_STAGE : CANCELLED_STAGE,
      },
      updatedAt: now(),
    });
    return 'done';
  }

  return {
    show: task => shownOrRetried(`accepted task ${task.taskId}`, () => showOnRow(task)),
  };
}
