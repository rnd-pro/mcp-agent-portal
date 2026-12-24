// The owner's acceptance of a result that waited for review, shown on the row. It reads the row and the journal
// only; the card is not involved, so a closed card does not stop it. A failed write is retried by the next poll.
import { acceptancePatch, outcomeOf } from './acceptance-patch.js';
import { DONE_STAGE, CANCELLED_STAGE, REVIEW_WAIT_STAGE } from './owner-stage.js';
import { RETRY_CODES } from './tracker-checked-writes.js';
// A write refused for these reasons would be refused again by the next poll; the poll must stop.
const FATAL_CODES = new Set(['generation_fenced', 'google_auth_required', 'quota_exceeded']);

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
  async function show(task) {
    try {
      return await showOnRow(task);
    } catch (error) {
      if (FATAL_CODES.has(error.code)) throw error;
      console.error(`[tracker-queue] accepted task ${task.taskId} is not shown on its row yet, the next poll retries: ${error.message}`);
      return 'retry';
    }
  }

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
      try {
        await writeRow(task, {
          ...patch,
          ...snapshotPatch({}),
        });
      } catch (error) {
        if (RETRY_CODES.has(error.code)) return 'retry';
        throw error;
      }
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
    show,
  };
}
