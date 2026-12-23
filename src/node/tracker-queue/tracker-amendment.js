// An owner's scope amendment of a tracker task, made through its source row: the row is the task's source of
// truth, so the change is written there and reaches the card the way every tracker edit does (the next poll
// detects a new input revision, MAIN applies it, a running stage is stopped and replanned, and a result of
// the older revision is fenced). The write is refused when the row's input changed since the amendment was
// previewed (`expectedFingerprint`) or between reading and writing it (every input field is guarded).
import { tryFileLock } from '../ops/file-lock.js';
import { inputSnapshot } from './input-revision.js';
import { claimedRow } from './tracker-claim.js';
import { RETRY_CODES } from './tracker-checked-writes.js';

/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */

const ACTIVE_STATES = new Set([
  'claimed',
  'running',
]);

/**
 * @typedef {object} ScopeAmendment
 * @property {string} [title]
 * @property {string} [body]
 * @property {string[]|string} [acceptanceCriteria]
 */

/**
 * @typedef {object} AmendmentResult
 * @property {boolean} ok
 * @property {string} [reason] busy, not_running, row_missing, unmapped_field, stale_revision, edit_settling,
 *   write_unconfirmed (the row may hold the change; the next poll sees it like any edit)
 * @property {number} [revision] the input revision the amendment becomes once the queue applies it
 * @property {string} [fingerprint] the row input fingerprint after the write, or the current one when refused
 * @property {string[]} [fields] row fields written, or the amendment fields with no row field
 */

/**
 * @param {object} context
 * @param {(task: TrackerTask, patch: Record<string, string>) => Promise<void>} context.writeRow
 * @param {(task: TrackerTask) => boolean} context.assignedHere
 * @param {string} context.owner
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {Record<string, string>} [context.cardFields]
 * @param {string[]} context.inputFields
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {string} context.lockPath the queue's poll lock
 * @param {number} context.lockStaleMs
 * @param {() => Promise<{tasks: TrackerTask[]}>} context.readTasks
 * @returns {(args: {taskId: string, patch: ScopeAmendment, expectedFingerprint?: string|null}) => Promise<AmendmentResult>}
 */
export function createAmendment(context) {
  let { fields, cardFields = {}, inputFields, journal, lockPath, lockStaleMs } = context;
  let { readTasks, writeRow, assignedHere, owner } = context;
  let rowFields = {
    title: fields.title,
    body: fields.description,
    acceptanceCriteria: cardFields.acceptance,
  };

  function rowPatch(patch) {
    let mapped = {};
    let unmapped = [];
    for (let [key, value] of Object.entries(patch ?? {})) {
      let field = rowFields[key];
      if (!field) {
        unmapped.push(key);
        continue;
      }
      mapped[field] = Array.isArray(value) ? value.join('\n') : String(value ?? '');
    }
    return {
      mapped,
      unmapped,
    };
  }

  return async function amendInput({ taskId, patch, expectedFingerprint = null }) {
    let { mapped, unmapped } = rowPatch(patch);
    if (unmapped.length || !Object.keys(mapped).length) {
      return {
        ok: false,
        reason: 'unmapped_field',
        fields: unmapped,
      };
    }
    let release = tryFileLock(lockPath, {
      staleMs: lockStaleMs,
    });
    if (!release) {
      return {
        ok: false,
        reason: 'busy',
      };
    }
    try {
      journal.reload();
      let entry = journal.get(taskId);
      if (!entry || !ACTIVE_STATES.has(entry.state)) {
        return {
          ok: false,
          reason: 'not_running',
        };
      }
      let { tasks } = await readTasks();
      let task = claimedRow(tasks, entry);
      if (!task && !tasks.some(row => row.taskId === taskId)) {
        return { ok: false, reason: 'row_missing' };
      }
      if (!task || task.claim?.owner !== owner || !assignedHere(task)) {
        return { ok: false, reason: 'stale_revision' };
      }
      let current = inputSnapshot(task.fields, inputFields).fingerprint;
      if (expectedFingerprint && current !== expectedFingerprint) {
        return {
          ok: false,
          reason: 'stale_revision',
          fingerprint: current,
        };
      }
      // An edit still settling on the row would be mixed into this amendment.
      if (entry.pending) {
        return {
          ok: false,
          reason: 'edit_settling',
          fingerprint: current,
        };
      }
      try {
        await writeRow(task, mapped);
      } catch (error) {
        if (!RETRY_CODES.has(error?.code)) throw error;
        return {
          ok: false,
          reason: error.code === 'row_changed' ? 'stale_revision' : error.code,
          fingerprint: current,
        };
      }
      return {
        ok: true,
        revision: (entry.revision ?? 1) + 1,
        fingerprint: inputSnapshot({
          ...task.fields,
          ...mapped,
        }, inputFields).fingerprint,
        fields: Object.keys(mapped),
      };
    } finally {
      release();
    }
  };
}
