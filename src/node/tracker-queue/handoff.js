// A running task whose row names another worker. The claim stays, and keeps the recipient out, until the dispatcher says
// that nothing of the task runs here and its work is saved. Each poll asks again, so a restart changes nothing.
import { UNCONFIRMED_STOP_PERSON_MS } from '../workflow-run-end.js';
import { isDecision } from './input-revision.js';

/** @typedef {import('./queue-journal.js').JournalEntry} JournalEntry */
/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */

/**
 * @param {object} context
 * @param {import('./tracker-queue.js').TrackerDispatcher} context.dispatcher
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {string} context.owner
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {(entry: object, task: object, report: object) => Promise<object>} context.reportProgress
 * @param {(entry: object, task: object) => Promise<string>} context.renewClaim
 * @param {(entry: object, task: object, state: string, message: string) => Promise<object>} context.release
 * @param {ReturnType<typeof import('./tracker-alert.js').createTrackerAlert>} context.alert
 * @param {() => number} context.now
 */
export function createHandoff({ dispatcher, fields, owner, journal, reportProgress, renewClaim, release, alert, now }) {
  function reasonOf(state, detail, recipient, isMissing) {
    if (state === 'stopping') return `reassigned to ${recipient}; ${owner} releases the task once its running work has stopped: ${detail}`;
    if (isMissing) return `the handoff to ${recipient} is blocked: ${detail}. A person must end the task or assign it back to ${owner}`;
    return `the handoff to ${recipient} is blocked: ${detail}. A person or agent at ${owner} must settle this`
      + ' and save only the changes of this task as WIP on a pushed development branch, or assign the task back';
  }

  // Remembered before the push starts, so that a restart does not try again.
  function retryPushes(entry, cardIds) {
    if (!cardIds?.length || entry.handoff.hasRetriedPush || !dispatcher.retryPush) return entry;
    let next = {
      ...entry,
      handoff: {
        ...entry.handoff,
        hasRetriedPush: true,
      },
    };
    journal.put(next);
    for (let cardId of cardIds) dispatcher.retryPush(cardId);
    return next;
  }

  /**
   * @param {JournalEntry} entry
   * @param {TrackerTask} task
   * @returns {Promise<{conflict: boolean, occupies: boolean, entry: JournalEntry}>}
   */
  return async function advanceHandoff(entry, task) {
    let recipient = String(task.fields[fields.assignee] ?? '').trim() || 'someone else';
    let { state, detail, notice, unpushedCards, isMissing } = await dispatcher.handoff(entry.sessionId);
    let isStopping = state === 'stopping';
    if (state === 'ready') {
      let left = {
        ...entry,
      };
      delete left.handoff;
      alert.forget('handoff_blocked', entry.taskId);
      if (notice) alert('handoff_unattributed', `Task ${entry.taskId} was handed to ${recipient}: ${notice}`, entry.taskId);
      return {
        conflict: false,
        occupies: false,
        entry: await release(left, task, 'released', `Released by ${owner}: reassigned to ${recipient}. ${detail}`),
      };
    }
    if (isStopping && now() - entry.handoff.since >= UNCONFIRMED_STOP_PERSON_MS) {
      state = 'blocked';
      detail = `the running work has not stopped: ${detail}`;
    }
    let current = retryPushes(entry, unpushedCards);
    let reason = reasonOf(state, detail, recipient, isMissing);
    if (state === 'blocked') alert('handoff_blocked', `Task ${entry.taskId}: ${reason}.`, entry.taskId);
    // The status is the owner's now: it may already be the start status for the recipient.
    let shown = await reportProgress({
      ...current,
      ...(isDecision(current) ? { reported: 'handoff' } : {}),
    }, task, {
      state: 'waiting',
      kind: 'handoff',
      reason,
      stage: state === 'blocked' ? `Waiting: handoff to ${recipient} is blocked` : `Waiting: work stops for the handoff to ${recipient}`,
    });
    return {
      conflict: await renewClaim(shown, task) === 'conflict',
      occupies: isStopping,
      entry: shown,
    };
  };
}
