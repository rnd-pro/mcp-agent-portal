import { inputSnapshot } from './input-revision.js';
import { endStageOf, withReviewLine } from './review-stage.js';
import { commitIdPatch, fillTemplate, findTask, mappedPatch } from './tracker-rows.js';
import { tryFileLock } from '../ops/file-lock.js';

/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */
/** @typedef {{taskId: string, sessionId: string, output?: string|null, commitId?: string}} Redelivery */
/** @typedef {{ok: boolean, idempotent?: boolean, reason?: string}} RedeliveryResult */

/**
 * @param {object} deps
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} deps.journal
 * @param {string} deps.lockPath
 * @param {number} deps.lockStaleMs
 * @param {() => Promise<{tasks: TrackerTask[]}>} deps.readTasks
 * @param {(task: TrackerTask) => boolean} deps.assignedHere
 * @param {string[]} deps.inputFields
 * @param {(task: object, patch: object, options?: object) => Promise<void>} deps.writeRow
 * @param {() => object} deps.finishedPatch
 * @param {(shown: {progress?: number, stage?: string}) => Record<string, string>} deps.snapshotPatch
 * @param {Record<string, string>} deps.donePatch
 * @param {import('./tracker-rows.js').TrackerFieldMap} deps.fields
 * @param {Record<string, string>} deps.notifications
 * @param {() => number} deps.now
 * @param {string} deps.owner
 * @param {{delivered?: (delivery: object) => Promise<void>|void}} deps.dispatcher
 * @returns {(args: Redelivery) => Promise<RedeliveryResult>}
 */
export function createRedeliver(deps) {
  let { journal, lockPath, lockStaleMs, readTasks, writeRow, finishedPatch, snapshotPatch } = deps;
  let { donePatch, fields, notifications, now, owner, dispatcher, assignedHere, inputFields, endAwaitsReview = false } = deps;
  async function redeliver({ taskId, sessionId, output = null, commitId }) {
    let release = tryFileLock(lockPath, { staleMs: lockStaleMs });
    if (!release) return { ok: false, reason: 'busy' };
    try {
      journal.reload();
      let entry = journal.get(taskId);
      if (!entry || entry.sessionId !== sessionId) return { ok: false, reason: 'no_entry' };
      if (entry.redelivered) return { ok: true, idempotent: true };
      if (entry.state !== 'failed') return { ok: false, reason: 'not_failed' };
      let { tasks } = await readTasks();
      let task = findTask(tasks, taskId, entry.rowKey);
      if (!task) return { ok: false, reason: 'row_missing' };
      if (task.claim || !assignedHere(task)) return { ok: false, reason: 'ownership_changed' };
      if (entry.lastStatus !== undefined && task.status !== entry.lastStatus) {
        return { ok: false, reason: 'status_changed' };
      }
      let current = inputSnapshot(task.fields, entry.inputFields ?? inputFields);
      if (entry.fingerprint && current.fingerprint !== entry.fingerprint) {
        return { ok: false, reason: 'stale_revision' };
      }
      if (fields.session !== fields.output && task.sessionId && task.sessionId !== sessionId) {
        return { ok: false, reason: 'session_changed' };
      }
      let commitNote = commitId ? 'Commit: ' + commitId : undefined;
      let message = endAwaitsReview
        ? withReviewLine(notifications.review, commitNote)
        : commitNote ?? fillTemplate(notifications.done, { taskId, owner, sessionId, reason: output ?? '' });
      let shown = { progress: 100, stage: endStageOf(endAwaitsReview) };
      let next = { ...entry, state: 'done', redelivered: true, shown, updatedAt: now() };
      delete next.reason;
      let delivery = {
        taskId, sessionId, revision: entry.revision ?? null, state: 'done', output,
      };
      await writeRow(task, {
        ...donePatch,
        ...finishedPatch(),
        ...mappedPatch([
          [fields.notification, message],
          ...(output ? [[fields.output, output]] : []),
        ]),
        ...commitIdPatch(task, fields, commitId),
        ...snapshotPatch(shown),
      }, {
        landed: {
          entry: next,
          delivery,
        },
      });
      journal.put(next);
      await dispatcher.delivered?.(delivery);
      return { ok: true, idempotent: false };
    } catch (error) {
      // The next poll records the delivery once it finds the result on the row.
      if (error.code === 'write_unconfirmed') return { ok: false, reason: error.code };
      throw error;
    } finally {
      release();
    }
  }

  return redeliver;
}

