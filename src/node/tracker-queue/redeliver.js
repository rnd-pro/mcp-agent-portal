// The board's delivery correction of a finished-as-failed tracker task: the queue re-writes the row to Done once,
// through the journal entry it owns. It never claims or runs the task. Dependencies come from the queue that owns
// the journal, the lock and the row writer (tracker-queue.js).
import { fillTemplate, findTask, formatTrackerDate, mappedPatch } from './tracker-rows.js';
import { tryFileLock } from '../ops/file-lock.js';

/**
 * @param {object} deps
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} deps.journal
 * @param {string} deps.lockPath
 * @param {number} deps.lockStaleMs
 * @param {() => Promise<{tasks: object[]}>} deps.readTasks
 * @param {(task: object, patch: object) => Promise<void>} deps.writeRow
 * @param {(shown: {progress?: number, stage?: string}) => Record<string, string>} deps.snapshotPatch
 * @param {Record<string, string>} deps.donePatch
 * @param {import('./tracker-rows.js').TrackerFieldMap} deps.fields
 * @param {Record<string, string>} deps.notifications
 * @param {import('./tracker-rows.js').TrackerDateFormat} deps.dateFormat
 * @param {() => number} deps.now
 * @param {string} deps.owner
 * @param {{delivered?: (delivery: object) => Promise<void>|void}} deps.dispatcher
 * @returns {(args: {taskId: string, sessionId: string, output?: string|null}) => Promise<{ok: boolean, idempotent?: boolean, reason?: string}>}
 */
export function createRedeliver({ journal, lockPath, lockStaleMs, readTasks, writeRow, snapshotPatch, donePatch, fields, notifications, dateFormat, now, owner, dispatcher }) {
  async function redeliver({ taskId, sessionId, output = null }) {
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
      let shown = { progress: 100, stage: 'Done' };
      await writeRow(task, {
        ...donePatch,
        ...mappedPatch([
          [fields.finishedAt, formatTrackerDate(now(), dateFormat)],
          [fields.notification, fillTemplate(notifications.done, { taskId, owner, sessionId, reason: output ?? '' })],
          ...(output ? [[fields.output, output]] : []),
        ]),
        ...snapshotPatch(shown),
      });
      let next = { ...entry, state: 'done', redelivered: true, shown, updatedAt: now() };
      delete next.reason;
      journal.put(next);
      await dispatcher.delivered?.({ taskId, sessionId, revision: entry.revision ?? null, state: 'done', output });
      return { ok: true, idempotent: false };
    } finally {
      release();
    }
  }

  return redeliver;
}

