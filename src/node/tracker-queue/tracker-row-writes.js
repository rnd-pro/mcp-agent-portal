// What the tracker queue writes back to a claimed row: progress (waiting, running again), claim renewal,
// acknowledgements of logical events, the release of a task that left this worker, and the result.
// Every write records the status it wrote, so the queue never takes its own status update for an event.
import { rowGuard } from './tracker-claim.js';
import { fillTemplate, formatClaim, formatTrackerDate, mappedPatch } from './tracker-rows.js';

/**
 * @param {object} context
 * @param {import('./task-sources.js').TrackerTaskSource} context.source
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {string} context.owner
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {{ claimed: Record<string, string>, done: Record<string, string>, failed: Record<string, string>, waiting: Record<string, string> }} context.patches
 * @param {Record<string, string>} context.notifications
 * @param {import('./tracker-rows.js').TrackerDateFormat} context.dateFormat
 * @param {number} context.leaseTtlMs
 * @param {(reason: string, message: string, taskId?: string) => void} context.alert
 * @param {(delivery: {taskId: string, sessionId: string|null, revision: number|null, state: string, output: string|null}) => Promise<void>|void} context.onDelivered
 * @param {() => number} context.now
 */
export function createRowWriter(context) {
  let { source, fields, owner, journal, patches, notifications, dateFormat, leaseTtlMs, alert, onDelivered, now } = context;

  function writeRow(task, patch) {
    return source.updateRow(task.rowKey, patch, rowGuard(task, fields));
  }

  // The entry after a write: the status it wrote is the queue's own, never an event.
  function withWrittenStatus(entry, patch) {
    let status = fields.status ? patch[fields.status] : undefined;
    return status === undefined ? entry : {
      ...entry,
      writtenStatus: status,
      lastStatus: status,
    };
  }

  // The claim cell value; a claim field shared with the notification field keeps the note below it.
  function claimCell(entry, expiresAt) {
    let claim = formatClaim({
      owner,
      token: entry.token,
      expiresAt,
    });
    return fields.claim === fields.notification && entry.note ? `${claim}\n${entry.note}` : claim;
  }

  function notePatch(entry) {
    return fields.notification === fields.claim ? {
      [fields.claim]: claimCell(entry, entry.expiresAt),
    } : mappedPatch([
      [fields.notification, entry.note ?? ''],
    ]);
  }

  async function finish(entry, task, state, reason, result, report = {}) {
    if (task && task.claim?.token === entry.token) {
      let message = report.notification ?? fillTemplate(notifications[state], {
        taskId: entry.taskId,
        owner,
        sessionId: entry.sessionId ?? '',
        reason: reason ?? 'run failed',
      });
      // The claim is cleared first, so a claim field shared with the notification field ends up holding the message.
      await writeRow(task, {
        [fields.claim]: '',
        ...(state === 'done' ? patches.done : patches.failed),
        ...mappedPatch([
          [fields.finishedAt, formatTrackerDate(now(), dateFormat)],
          [fields.notification, message],
          ...(report.output ? [[fields.output, report.output]] : []),
        ]),
      });
      try {
        await onDelivered({
          taskId: entry.taskId,
          sessionId: entry.sessionId ?? null,
          revision: entry.revision ?? null,
          state,
          output: report.output ?? reason ?? null,
        });
      } catch (error) {
        alert('delivery_not_recorded', `Task ${entry.taskId}: the result is on the row, but recording its delivery failed: ${error.message}`, entry.taskId);
      }
    }
    journal.put({
      ...withWrittenStatus(entry, state === 'done' ? patches.done : patches.failed),
      state,
      ...(reason ? { reason } : {}),
      updatedAt: now(),
    });
    result.finished.push({
      taskId: entry.taskId,
      state,
      ...(reason ? { reason } : {}),
    });
    // Completion event: alert plugins on both outcomes, so whoever submitted the task resumes on it.
    if (state === 'failed') alert('task_failed', `Task ${entry.taskId} failed: ${reason ?? 'run failed'}.`, entry.taskId);
    else alert('task_done', `Task ${entry.taskId} is done${report.output ? `: ${report.output}` : ''}.`, entry.taskId);
  }

  // Running and waiting runs report their state to the row once per change: a decision wait writes
  // waitingPatch and alerts, other waits only a note, and running again clears the note.
  async function reportProgress(entry, task, report) {
    let waiting = report.state === 'waiting';
    let reported = waiting ? `waiting:${report.kind ?? ''}:${report.reason ?? ''}` : 'running';
    if (!task || task.claim?.token !== entry.token || (entry.reported ?? 'running') === reported) return entry;
    let decision = waiting && report.kind === 'decision';
    let wasDecision = String(entry.reported ?? '').startsWith('waiting:decision:');
    let note = waiting ? fillTemplate(notifications[decision ? 'decision' : 'waiting'], {
      taskId: entry.taskId,
      owner,
      sessionId: entry.sessionId ?? '',
      reason: report.reason ?? report.kind ?? 'waiting',
    }) : (entry.answerText ?? '');
    let statusPatch = decision ? patches.waiting : wasDecision ? patches.claimed : {};
    let updated = withWrittenStatus({
      ...entry,
      reported,
      note,
      updatedAt: now(),
    }, statusPatch);
    await writeRow(task, {
      ...statusPatch,
      ...notePatch(updated),
    });
    journal.put(updated);
    if (decision) alert('task_needs_decision', `Task ${entry.taskId} needs a decision: ${report.reason ?? 'see the board'}.`, entry.taskId);
    return updated;
  }

  /**
   * Keep the claim of a running task: renew it at half its lease, or write it back when it was cleared. Another
   * owner's live claim is a conflict (the lease ran out while this installation was away): nothing is written
   * and the caller stops its run.
   * @param {object} entry
   * @param {object|null} task
   * @returns {Promise<'renewed'|'current'|'conflict'|'missing'>}
   */
  async function renewClaim(entry, task) {
    if (!task) return 'missing';
    let current = task.claim;
    if (current && current.token !== entry.token && current.expiresAt > now()) {
      alert('claim_conflict', `Task ${entry.taskId} is claimed by ${current.owner} while ${owner} runs it; the run here stops.`, entry.taskId);
      return 'conflict';
    }
    let renewDue = current?.token !== entry.token || entry.expiresAt - now() < leaseTtlMs / 2;
    if (!renewDue) return 'current';
    let expiresAt = now() + leaseTtlMs;
    await writeRow(task, {
      [fields.claim]: claimCell(entry, expiresAt),
    });
    journal.put({
      ...entry,
      rowKey: task.rowKey,
      expiresAt,
      updatedAt: now(),
    });
    return 'renewed';
  }

  /**
   * Acknowledge a logical event on the row (the notification note; the claim stays on the first line).
   * @param {object} entry
   * @param {object} task
   * @param {string} note
   * @returns {Promise<object>} the entry with the note
   */
  async function acknowledge(entry, task, note) {
    let updated = {
      ...entry,
      note,
      updatedAt: now(),
    };
    if (task.claim?.token === entry.token) await writeRow(task, notePatch(updated));
    return updated;
  }

  /**
   * The orchestrator's answer for the owner, written once per answer: the row's notification shows it. A task
   * this worker no longer claims is left for the next poll.
   * @param {object} entry
   * @param {object} task
   * @param {{ key: string, text: string }|null} answer
   * @returns {Promise<object>} the entry with the answer recorded
   */
  async function reportAnswer(entry, task, answer) {
    if (!answer || entry.answeredKey === answer.key || task.claim?.token !== entry.token) return entry;
    let updated = {
      ...(await acknowledge(entry, task, answer.text)),
      answeredKey: answer.key,
      answerText: answer.text,
    };
    journal.put(updated);
    return updated;
  }

  /**
   * The task left this worker (reassigned) or was cancelled by the owner: clear the claim so the next
   * owner can take the row, leave the owner's status, and keep the entry so its result is fenced.
   * @param {object} entry
   * @param {object} task
   * @param {'released'|'cancelled'} state
   * @param {string} message
   * @returns {Promise<object>}
   */
  async function release(entry, task, state, message) {
    if (task.claim?.token === entry.token) {
      await writeRow(task, {
        [fields.claim]: '',
        ...mappedPatch([
          [fields.notification, message],
        ]),
      });
    }
    let updated = {
      ...entry,
      state,
      reason: message,
      updatedAt: now(),
    };
    journal.put(updated);
    return updated;
  }

  return {
    writeRow,
    withWrittenStatus,
    claimCell,
    finish,
    reportProgress,
    renewClaim,
    acknowledge,
    reportAnswer,
    release,
  };
}
