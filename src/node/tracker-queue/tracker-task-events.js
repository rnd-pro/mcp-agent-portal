// The logical events of the tasks a tracker queue runs (input-revision.js), delivered to its dispatcher once
// each, and the revision check that keeps a result of an older input off the row.
import {
  DEFAULT_STATUS_EVENTS,
  detectTaskEvents,
  inputSnapshot,
  isDecision,
  markHandled,
  rebaselineInput,
  queueInputFields,
  withHandoff,
} from './input-revision.js';
import { outcomeOf } from './acceptance-patch.js';
import { PAUSED_STATUS } from './tracker-continuity.js';

/** @typedef {import('./queue-journal.js').JournalEntry} JournalEntry */
/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */
/** @typedef {{events: Array<{taskId: string, kind: string, revision: number}>}} PollEvents */

/**
 * @param {object} context
 * @param {import('./tracker-queue.js').TrackerDispatcher} context.dispatcher
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {import('./tracker-queue.js').TrackerQueueOptions} context.options
 * @param {number} context.coalesceMs
 * @param {string} context.owner
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {(task: TrackerTask) => boolean} context.assignedHere
 * @param {(status: string) => boolean} context.asksToRun whether a status is the owner's request to start or continue a task
 * @param {(entry: JournalEntry, task: TrackerTask, note: string, edited: boolean) => Promise<JournalEntry>} context.acknowledge
 * @param {(entry: JournalEntry, task: TrackerTask, state: 'released'|'cancelled'|'done', message: string) => Promise<JournalEntry>} context.release
 * @param {ReturnType<typeof import('./tracker-alert.js').createTrackerAlert>} context.alert
 * @param {() => number} context.now
 * @returns {{
 *   inputFields: string[],
 *   statusEvents: {pause: string[], cancel: string[], done: string[]},
 *   applyOwnerStatus: (entry: JournalEntry, task: TrackerTask, kind: 'cancellation'|'completion'|'pause',
 *     result: PollEvents) => Promise<JournalEntry>,
 *   applyAcceptance: (entry: JournalEntry|undefined, task: TrackerTask, result: PollEvents) => Promise<void>,
 *   closeHandedOver: (entry: JournalEntry|undefined, task: TrackerTask, result: PollEvents) => Promise<void>,
 *   applyTaskEvents: (entry: JournalEntry, task: TrackerTask|null, result: PollEvents) => Promise<JournalEntry>,
 *   revisionVerified: (entry: JournalEntry, task: TrackerTask|null, report: {revision?: number|null}) => boolean
 * }}
 */
export function createTaskEvents(context) {
  let { dispatcher, fields, options, coalesceMs, owner, journal } = context;
  let { assignedHere, asksToRun, acknowledge, release, alert, now } = context;
  let inputFields = queueInputFields(options);
  let statusEvents = {
    pause: [
      ...(options.statusEvents?.pause ?? DEFAULT_STATUS_EVENTS.pause).map(status => status.toLowerCase()),
      PAUSED_STATUS,
    ],
    cancel: (options.statusEvents?.cancel ?? DEFAULT_STATUS_EVENTS.cancel).map(status => status.toLowerCase()),
    done: (options.statusEvents?.done ?? DEFAULT_STATUS_EVENTS.done).map(status => status.toLowerCase()),
  };
  let priorityField = options.cardFields?.priority ?? null;
  let projectFields = ['project', 'projectRoot', 'repository']
    .map(key => options.cardFields?.[key]).filter(Boolean);

  // A refused event holds only its own task: the next poll delivers it again under the same key.
  async function deliver(sessionId, task, event) {
    try {
      let applied = await dispatcher.applyEvent(sessionId, task, event);
      alert.forget('event_failed', task.taskId);
      return applied;
    } catch (error) {
      if (error.code === 'generation_fenced') throw error;
      alert('event_failed', `Task ${task.taskId}: its ${event.kind.replace('_', ' ')} could not be applied: ${error.message}. The next poll tries again.`, task.taskId);
      throw Object.assign(new Error(error.message, { cause: error }), { code: 'event_failed' });
    }
  }

  /**
   * Deliver the logical events of a running task (input revisions, status events, reassignment) to the
   * dispatcher once each, acknowledge them on the row, and release a task that left this worker. A dispatcher with
   * `handoff` says later when a reassigned task can be released (handoff.js).
   * @param {JournalEntry} entry
   * @param {TrackerTask|null} task
   * @param {{events: Array<{taskId: string, kind: string, revision: number}>}} result
   * @returns {Promise<JournalEntry>}
   */
  async function applyTaskEvents(entry, task, result) {
    if (!task || !dispatcher.applyEvent) return entry;
    let snapshot = inputSnapshot(task.fields, inputFields);
    let baseline = rebaselineInput(entry, snapshot, inputFields);
    let detected = detectTaskEvents({
      entry: baseline,
      task: {
        ...task,
        fields: {
          ...task.fields,
          assignee: String(task.fields[fields.assignee] ?? ''),
        },
      },
      assignedHere: assignedHere(task),
      asksToRun: asksToRun(task.status),
      snapshot,
      statusEvents,
      priorityField,
      projectFields,
      coalesceMs,
      now: now(),
    });
    let next = detected.entry;
    for (let event of detected.events) {
      if (next.handled?.includes(event.key)) continue;
      let applied = await deliver(entry.sessionId ?? '', task, event);
      next = markHandled(next, event.key);
      result.events.push({
        taskId: entry.taskId,
        kind: event.kind,
        revision: event.revision,
      });
      if (entry.handoff) alert.forget('handoff_blocked', entry.taskId);
      if (event.kind === 'reassignment' && dispatcher.handoff && entry.sessionId) {
        next = withHandoff(next, now());
        continue;
      }
      if (event.kind === 'reassignment' || event.kind === 'cancellation' || event.kind === 'completion') {
        let nextState = event.kind === 'cancellation' ? 'cancelled'
          : event.kind === 'completion' ? 'done'
            : 'released';
        return release(next, task, nextState, applied?.note ?? `${event.kind} acknowledged by ${owner}`);
      }
      // While a question is open the row shows it again instead of a receipt.
      if (applied?.stillOpen && isDecision(next)) next = { ...next, reshow: true };
      else if (applied?.note) next = await acknowledge(next, task, applied.note, Boolean(event.fingerprint));
    }
    if (next !== entry) journal.put(next);
    return next;
  }

  /**
   * A result is returned to the row only for the revision the row states now: an edit still settling, or a
   * result of an earlier revision, keeps the task open.
   * @param {JournalEntry} entry
   * @param {TrackerTask|null} task
   * @param {{revision?: number|null}} report
   * @returns {boolean}
   */
  function revisionVerified(entry, task, report) {
    if (!task || !dispatcher.applyEvent) return true;
    let current = inputSnapshot(task.fields, inputFields).fingerprint;
    let resultRevision = report.revision ?? entry.revision ?? 1;
    return current === (entry.fingerprint ?? current) && resultRevision === (entry.revision ?? 1);
  }

  /**
   * Delivers the status a person gave a task whose row is on the history tab. The row is not written.
   * @param {JournalEntry} entry
   * @param {TrackerTask} task
   * @param {'cancellation'|'completion'|'pause'} kind
   * @param {{events: Array<{taskId: string, kind: string, revision: number}>}} result
   * @returns {Promise<JournalEntry>}
   */
  async function applyOwnerStatus(entry, task, kind, result) {
    let revision = entry.revision ?? 1;
    let statusCount = (entry.statusEvents ?? 0) + 1;
    let event = {
      kind,
      key: `${entry.taskId}:${kind}:${revision}:${task.status.toLowerCase()}:${statusCount}`,
      revision,
      status: task.status,
    };
    let applied = entry.sessionId && dispatcher.applyEvent ? await deliver(entry.sessionId, task, event) : null;
    result.events.push({
      taskId: entry.taskId,
      kind,
      revision,
    });
    return {
      ...markHandled(entry, event.key),
      statusEvents: statusCount,
      lastStatus: task.status,
      paused: kind === 'pause',
      ...(kind === 'pause' ? {} : { reason: applied?.note ?? `${kind} acknowledged by ${owner}` }),
      updatedAt: now(),
    };
  }

  // The card of an ended row while it or a card below is open. Below a closed card one look is enough.
  function cardToEnd(entry, task, key) {
    let card = dispatcher.locate?.(task, entry.sessionId ?? '').card;
    if (!card?.closed) return card ?? null;
    if (entry.handled?.includes(key)) return null;
    if (dispatcher.rests?.(card.sessionId) === false) return card;
    journal.put(markHandled(entry, key));
    return null;
  }

  /**
   * The owner's word on an ended task while its card or a card below is open: a done status accepts it, a cancel status
   * drops it. The status is the owner's own, so the row needs no write; a start status reopens the task (continuation.js).
   * A done status the queue wrote itself closes the card the same way, once automatic-done.js has looked at it again.
   * @param {JournalEntry|undefined} entry
   * @param {TrackerTask} task
   * @param {{events: Array<{taskId: string, kind: string, revision: number}>}} result
   */
  async function applyAcceptance(entry, task, result) {
    if (!['done', 'failed'].includes(entry?.state ?? '') || !entry?.sessionId || !dispatcher.applyEvent || !assignedHere(task)) return;
    let status = task.status.toLowerCase();
    let isOwn = status === String(entry.writtenStatus ?? '').toLowerCase();
    if (isOwn && !entry.accepted) return;
    let kind = statusEvents.done.includes(status) ? 'completion' : statusEvents.cancel.includes(status) ? 'cancellation' : null;
    if (!kind) return;
    let revision = entry.revision ?? 1;
    let event = {
      kind,
      key: `${entry.taskId}:accepted:${kind}:${revision}`,
      revision,
      status: task.status,
    };
    if (!cardToEnd(entry, task, event.key)) return;
    await deliver(entry.sessionId, task, event);
    journal.put({
      ...markHandled(entry, event.key),
      accepted: undefined,
      ...(kind === 'cancellation' ? { state: 'cancelled' } : {}),
    });
    result.events.push({
      taskId: entry.taskId,
      kind,
      revision,
    });
  }

  /**
   * The row of a task released to another worker ended there: the card that stayed here closes with it. The row is
   * the recipient's and is not written.
   * @param {JournalEntry|undefined} entry
   * @param {TrackerTask} task
   * @param {PollEvents} result
   */
  async function closeHandedOver(entry, task, result) {
    if (entry?.state !== 'released' || !entry.sessionId || !dispatcher.applyEvent || assignedHere(task)) return;
    let outcome = outcomeOf(task.status, statusEvents);
    if (!outcome) return;
    let revision = entry.revision ?? 1;
    /** @type {import('./input-revision.js').TaskEvent} */
    let event = {
      kind: 'handed_over',
      key: `${entry.taskId}:handed_over:${revision}:${entry.statusEvents ?? 0}:${outcome}`,
      revision,
      status: task.status,
      assignee: String(task.fields[fields.assignee] ?? '').trim(),
      isCancelled: outcome === 'cancel',
    };
    if (entry.handled?.includes(event.key) || !cardToEnd(entry, task, event.key)) return;
    await deliver(entry.sessionId, task, event);
    journal.put(markHandled(entry, event.key));
    result.events.push({
      taskId: entry.taskId,
      kind: event.kind,
      revision,
    });
  }

  return {
    inputFields,
    statusEvents,
    closeHandedOver,
    applyOwnerStatus,
    applyAcceptance,
    applyTaskEvents,
    revisionVerified,
  };
}
