// The status a tracker row gets at the end of its work, and the done status the queue writes itself when nobody has to accept the
// result. The card closes at the next poll, and only while its result still stands; until then the row can go back to review.
import { acceptedStatusOf, withReviewEnding, withReviewLine } from './review-stage.js';
import { REVIEW_WAIT_STAGE } from './owner-stage.js';
import { shownOrRetried } from './tracker-acceptance.js';
import { fillTemplate } from './tracker-rows.js';

/** @typedef {import('./queue-journal.js').JournalEntry} JournalEntry */
/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */
/** @typedef {{ accepted: boolean, statusKept: boolean }} EndStatus */

/**
 * @param {object} context
 * @param {string} context.field the status column
 * @param {{ done: Record<string, string>, failed: Record<string, string> }} context.patches
 * @param {boolean} context.endAwaitsReview the end status waits for the owner's review
 * @param {{ done?: string[] }} [context.statusEvents]
 * @param {(status: string) => boolean} context.asksToRun whether a status is a start status
 */
export function createEndStatus({ field, patches, endAwaitsReview, statusEvents, asksToRun }) {
  let acceptedStatus = acceptedStatusOf(statusEvents);

  // A start status is no state of its own and is replaced.
  function isOfPerson(entry, task) {
    let known = entry.writtenStatus ?? entry.claimedStatus;
    return known !== undefined && task.status.toLowerCase() !== known.toLowerCase();
  }

  return {
    /**
     * Without a review status at the end, a status a person set is replaced: no later status would end that row.
     * @param {JournalEntry} entry
     * @param {TrackerTask} task the claimed row
     * @param {string} state
     * @param {{ accepted?: boolean }} report
     * @returns {EndStatus}
     */
    decide(entry, task, state, report) {
      let byPerson = isOfPerson(entry, task);
      return {
        accepted: Boolean(state === 'done' && endAwaitsReview && report.accepted && acceptedStatus && !byPerson),
        statusKept: byPerson && endAwaitsReview && !asksToRun(task.status),
      };
    },

    /**
     * @param {string} state
     * @param {Partial<EndStatus>} [end]
     * @returns {Record<string, string>}
     */
    patch(state, { accepted = false, statusKept = false } = {}) {
      let patch = { ...(state === 'done' ? patches.done : patches.failed) };
      if (accepted && acceptedStatus) patch[field] = acceptedStatus;
      if (statusKept) delete patch[field];
      return patch;
    },

    /**
     * The result text of a row that waits for the owner although the board needs no acceptance.
     * @param {{ accepted?: boolean, output?: string }} report
     * @param {EndStatus} end
     * @param {TrackerTask} task
     * @returns {string|undefined}
     */
    output(report, { accepted, statusKept }, task) {
      if (!report.accepted || accepted || !report.output) return report.output;
      let reason = statusKept ? `the status "${task.status}" was set by a person`
        : endAwaitsReview && !acceptedStatus ? 'this queue has no done status' : null;
      return withReviewEnding(report.output, reason);
    },
  };
}

/**
 * @param {object} context
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {Record<string, string>} context.donePatch
 * @param {Record<string, string>} context.notifications
 * @param {string} context.owner
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {import('./tracker-queue.js').TrackerDispatcher} context.dispatcher
 * @param {(task: TrackerTask, patch: object) => Promise<void>} context.writeRow
 * @param {(entry: object, patch: object) => object} context.withWrittenStatus
 * @param {(shown: object) => object} context.snapshotPatch
 * @param {(entry: JournalEntry, task: TrackerTask, report: object) => boolean} context.revisionVerified
 * @param {(task: TrackerTask) => boolean} context.assignedHere
 * @param {(reason: string, message: string, taskId?: string) => void} context.alert
 * @param {() => number} context.now
 */
export function createAutomaticDone(context) {
  let { fields, donePatch, notifications, owner, journal, dispatcher, writeRow, withWrittenStatus, snapshotPatch } = context;
  let { revisionVerified, assignedHere, alert, now } = context;

  // From here on the row is like any row that waits for review, so a done status of the owner closes the card.
  function waitForOwner(entry, task, reason = '') {
    // After a stop right behind the write that set the row back, its review status is the queue's own.
    let isSetBack = task.status === donePatch[fields.status];
    journal.put({
      ...withWrittenStatus({
        ...entry,
        accepted: undefined,
        writtenStatus: undefined,
      }, isSetBack ? donePatch : {}),
      shown: {
        ...entry.shown,
        stage: REVIEW_WAIT_STAGE,
      },
      updatedAt: now(),
    });
    if (isSetBack) alert('task_done', `Task ${entry.taskId} waits for the owner's review after all${reason ? `: ${reason}` : ''}.`, entry.taskId);
  }

  function notificationOf(entry, task, reason) {
    let text = String(task.fields[fields.notification] ?? '');
    let done = fillTemplate(notifications.done, {
      taskId: entry.taskId,
      owner,
      sessionId: entry.sessionId ?? '',
      reason: '',
    });
    let rest = text.startsWith(done) ? text.slice(done.length).trimStart() : text;
    return [withReviewLine(notifications.review, `Set back to review: ${reason}.`), rest].filter(Boolean).join('\n\n');
  }

  async function setBack(entry, task, reason) {
    await writeRow(task, {
      ...donePatch,
      ...(fields.notification ? { [fields.notification]: notificationOf(entry, task, reason) } : {}),
      ...snapshotPatch({
        stage: REVIEW_WAIT_STAGE,
      }),
    });
    waitForOwner(entry, task, reason);
  }

  function acceptanceGapOf(entry, task) {
    return dispatcher.acceptanceGap ? dispatcher.acceptanceGap(entry.sessionId, task) : 'its result cannot be checked again';
  }

  /** @returns {Promise<'retry'|void>} */
  async function settle(task, isArchived) {
    let entry = journal.get(task.taskId);
    if (entry?.state !== 'done' || !entry.accepted || !entry.sessionId || !assignedHere(task)) return;
    if (journal.openWrite(task.taskId)) return 'retry';
    let { card = null, problem = null } = dispatcher.locate?.(task, entry.sessionId) ?? {};
    if (!card && problem) return 'retry';
    if (!card || card.closed) {
      journal.put({
        ...entry,
        accepted: undefined,
      });
      return;
    }
    // A person gave the row another status or moved it to the history tab, which is the owner's word.
    if (isArchived || task.status.toLowerCase() !== String(entry.writtenStatus ?? '').toLowerCase()) {
      waitForOwner(entry, task);
      return;
    }
    let reason = revisionVerified(entry, task, {}) ? acceptanceGapOf(entry, task) : 'the row has new input';
    if (reason) await setBack(entry, task, reason);
  }

  return {
    /**
     * Looks again at a done status the queue wrote itself while the card is still open. What is left of it closes the card
     * (tracker-task-events.js). A stop at any point leaves a row that the next poll judges again.
     * @param {TrackerTask} task
     * @param {boolean} isArchived the row is on the history tab, which is never written
     * @returns {Promise<'retry'|void>} `retry`: nothing was decided, so the card must stay open in this poll
     */
    settle: (task, isArchived) => shownOrRetried(`the review of task ${task.taskId}`, () => settle(task, isArchived)),
  };
}
