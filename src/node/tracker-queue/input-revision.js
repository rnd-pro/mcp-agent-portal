// Input revisions and logical events of a claimed tracker task. The input is the set of row fields that
// state the task (title, description, context, priority, acceptance, related, project); its fingerprint
// never covers a field the queue writes, so the queue's own status and output updates are not changes.
// Each poll compares the row with what the journal entry last applied:
// - an input change is acted on once it stayed the same for `coalesceMs` (edits coalesce), and becomes a
//   new input revision (a requirement change, an owner response while a decision is open, or a priority);
// - a status change someone else made maps an existing status onto pause, resume, cancellation or an
//   owner response; the status the queue wrote itself is ignored. While a question is open only a start status is an
//   answer, and any other status makes the row show the question again;
// - an assignee other than this worker is a reassignment, and this worker again before the release cancels it.
// A missed event is the difference between the row and the entry, so it is recovered on the next poll;
// every event has a stable key, and a key already handled is not delivered again.
import crypto from 'node:crypto';

import { DEFAULT_FIELDS, writtenFieldNames } from './tracker-rows.js';

const HANDLED_KEYS_KEPT = 50;

export const DEFAULT_STATUS_EVENTS = {
  pause: ['draft', 'paused'],
  cancel: ['rejected', 'cancelled'],
  done: ['done', 'completed'],
};

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function normalize(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ');
}

/**
 * Version of the fingerprint a journal entry records with the input fields it covers. An entry of an older
 * build (no version, fields only in inputValues) is compared by the fields both builds read.
 */
export const FINGERPRINT_VERSION = 2;

/**
 * @typedef {object} InputSnapshot
 * @property {string} fingerprint
 * @property {Record<string, string>} values hash per input field
 */

/**
 * @param {Record<string, string>} values hash per input field
 * @returns {InputSnapshot}
 */
function snapshotOf(values) {
  let sorted = {};
  for (let name of Object.keys(values).sort()) sorted[name] = values[name];
  return {
    fingerprint: hash(JSON.stringify(sorted)),
    values: sorted,
  };
}

/**
 * @param {Record<string, string>} rowFields
 * @param {string[]} inputFields
 * @returns {InputSnapshot}
 */
export function inputSnapshot(rowFields, inputFields) {
  let values = {};
  for (let name of inputFields) values[name] = hash(normalize(rowFields[name]));
  return snapshotOf(values);
}

/**
 * Move an entry whose fingerprint covers another set of input fields (an update added or removed one) to the
 * current set. A field only the new build reads takes the row's value as its baseline, so the update itself
 * is never a requirement change; a field both builds read keeps the applied value, so a real edit of it
 * still is one.
 * @param {import('./queue-journal.js').JournalEntry} entry
 * @param {InputSnapshot} snapshot the row's input now
 * @param {string[]} inputFields
 * @returns {import('./queue-journal.js').JournalEntry} the same entry when nothing changes
 */
export function rebaselineInput(entry, snapshot, inputFields) {
  if (!entry.inputValues) return entry;
  let current = [...inputFields].sort();
  let recorded = entry.inputFields ?? Object.keys(entry.inputValues).sort();
  if (entry.fingerprintVersion === FINGERPRINT_VERSION && JSON.stringify(recorded) === JSON.stringify(current)) return entry;
  let values = {};
  for (let name of current) values[name] = recorded.includes(name) ? entry.inputValues[name] : snapshot.values[name];
  let baseline = snapshotOf(values);
  return {
    ...entry,
    fingerprint: baseline.fingerprint,
    inputValues: baseline.values,
    inputFields: current,
    fingerprintVersion: FINGERPRINT_VERSION,
  };
}

/**
 * @param {Record<string, string>} [before]
 * @param {Record<string, string>} [after]
 * @returns {string[]} input fields whose value changed
 */
export function changedFields(before = {}, after = {}) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(name => before[name] !== after[name]).sort();
}

/**
 * The row fields that form a task's input: the title and description, the context and card fields the
 * dispatcher reads, never a field the queue writes or the assignee and status.
 * @param {object} options
 * @param {import('./tracker-rows.js').TrackerFieldMap} options.fields
 * @param {string[]} [options.contextFields]
 * @param {Record<string, string>} [options.cardFields]
 * @param {string[]} options.writtenFields
 * @returns {string[]}
 */
export function taskInputFields({ fields, contextFields = [], cardFields = {}, writtenFields }) {
  let excluded = new Set([...writtenFields, fields.assignee, fields.status, fields.id]);
  return [...new Set([fields.title, fields.description, ...contextFields, ...Object.values(cardFields)])]
    .filter(name => name && !excluded.has(name));
}

/**
 * The input fields of a queue, by its options.
 * @param {import('./tracker-queue.js').TrackerQueueOptions} options
 * @returns {string[]}
 */
export function queueInputFields(options) {
  if (options.inputFields) return options.inputFields;
  let fields = {
    ...DEFAULT_FIELDS,
    ...options.fields,
  };
  return taskInputFields({
    fields,
    contextFields: options.contextFields,
    cardFields: options.cardFields,
    writtenFields: writtenFieldNames(fields, [
      options.claimedPatch,
      options.donePatch,
      options.failedPatch,
      options.waitingPatch,
    ].map(patch => patch ?? {})),
  });
}

/**
 * @typedef {object} TaskEvent
 * @property {'requirement_change'|'owner_response'|'priority'|'pause'|'resume'|'cancellation'|'completion'|'reassignment'|'handoff_cancelled'|'handed_over'} kind
 * @property {string} key stable per logical event
 * @property {number} revision the input revision after the event
 * @property {string} [fingerprint]
 * @property {string[]} [changed] input fields changed by the event
 * @property {string} [status] the row status that caused it
 * @property {string} [assignee]
 * @property {boolean} [isCancelled] the recipient's task was cancelled, not done
 * @property {boolean} [settling] a resume while an edit of the row is still settling
 * @property {boolean} [answersDecision] a resume that also answers the decision the row shows
 */

/**
 * Whether the row shows a question to its owner.
 * @param {import('./queue-journal.js').JournalEntry} entry
 * @returns {boolean}
 */
export function isDecision(entry) {
  return String(entry.reported ?? '').startsWith('waiting:decision:');
}

/**
 * After a stop around the write of a question: when the row shows the question, the entry as of that write, so that a
 * status the owner set since answers it. The next report writes it again with its alert.
 * @param {import('./queue-journal.js').JournalEntry} entry
 * @param {import('./tracker-rows.js').TrackerTask|null|undefined} task
 * @param {string} field the notification column
 * @returns {import('./queue-journal.js').JournalEntry}
 */
export function withShownQuestion({ asking, ...entry }, task, field) {
  if (!asking || String(task?.fields[field] ?? '').trim() !== asking.text.trim()) return entry;
  return {
    ...asking.entry,
    announced: entry.announced,
    reshow: true,
  };
}

/**
 * @param {import('./queue-journal.js').JournalEntry} entry
 * @param {number} since
 * @returns {import('./queue-journal.js').JournalEntry} the entry from the reassignment to its release or its return
 */
export function withHandoff(entry, since) {
  return {
    ...entry,
    handoff: {
      reported: entry.reported ?? 'running',
      since,
    },
  };
}

/**
 * The entry of a task that came back before its release: what the row showed before the handoff is shown again.
 * @param {import('./queue-journal.js').JournalEntry} entry
 * @returns {import('./queue-journal.js').JournalEntry}
 */
export function withoutHandoff({ handoff, ...entry }) {
  return {
    ...entry,
    reported: handoff.reported,
    ...(handoff.reported === 'running' ? {} : { reshow: true }),
  };
}

function endingOf(task, entry, statusEvents) {
  let status = task.status.toLowerCase();
  if (status === String(entry.writtenStatus ?? '').toLowerCase()) return null;
  if (statusEvents.cancel.includes(status)) return 'cancellation';
  return (statusEvents.done ?? []).includes(status) ? 'completion' : null;
}

/**
 * The logical events of one poll for a claimed task, and the journal entry after them.
 * @param {object} options
 * @param {import('./queue-journal.js').JournalEntry} options.entry
 * @param {import('./tracker-rows.js').TrackerTask} options.task
 * @param {boolean} options.assignedHere
 * @param {boolean} [options.asksToRun] the row's status is the owner's request to start or continue the task
 * @param {InputSnapshot} options.snapshot
 * @param {{pause: string[], cancel: string[], done?: string[]}} options.statusEvents
 * @param {string|null} options.priorityField
 * @param {string[]} [options.projectFields] row fields that select the project or checkout
 * @param {number} options.coalesceMs
 * @param {number} options.now
 * @returns {{events: TaskEvent[], entry: import('./queue-journal.js').JournalEntry}}
 */
export function detectTaskEvents(options) {
  let {
    entry, task, assignedHere, asksToRun = false, snapshot, statusEvents,
    priorityField, projectFields = [], coalesceMs, now,
  } = options;
  let returned = Boolean(assignedHere && entry.handoff);
  let held = entry;
  if (returned) entry = withoutHandoff(entry);
  let next = {
    ...entry,
  };
  let events = [];
  let revision = entry.revision ?? 1;
  let waitingForDecision = isDecision(entry);
  if (!assignedHere) {
    if (entry.handoff) {
      // The owner ends the task before it is handed over: the claim goes with it.
      let end = endingOf(task, entry, statusEvents);
      if (end) {
        next.statusEvents = (entry.statusEvents ?? 0) + 1;
        next.lastStatus = task.status;
        delete next.handoff;
        events.push({
          kind: end,
          key: `${entry.taskId}:${end}:${revision}:${task.status.toLowerCase()}:${next.statusEvents}`,
          revision,
          status: task.status,
        });
      }
      return {
        events,
        entry: next,
      };
    }
    next.statusEvents = (entry.statusEvents ?? 0) + 1;
    let assignee = normalize(task.fields?.assignee ?? '');
    events.push({
      kind: 'reassignment',
      key: `${entry.taskId}:reassignment:${revision}:${next.statusEvents}`,
      revision,
      assignee,
    });
    return {
      events,
      entry: next,
    };
  }
  let inputChanged = snapshot.fingerprint !== entry.fingerprint;
  let stable = entry.pending?.fingerprint === snapshot.fingerprint
    && now - entry.pending.firstSeenAt >= coalesceMs;
  let projectEdited = inputChanged && projectFields.some(name => entry.inputValues?.[name] !== snapshot.values[name]);
  // Like a pause, a handoff ends only once the new project is known.
  if (returned && projectEdited && !stable) {
    return {
      events,
      entry: {
        ...held,
        pending: entry.pending?.fingerprint === snapshot.fingerprint ? entry.pending : {
          fingerprint: snapshot.fingerprint,
          firstSeenAt: now,
        },
      },
    };
  }
  let resumeAfterEdit = false;
  let status = task.status.toLowerCase();
  let lastStatus = String(entry.lastStatus ?? entry.claimedStatus ?? '').toLowerCase();
  let selfWritten = !entry.paused && status === String(entry.writtenStatus ?? '').toLowerCase();
  let doneStatuses = statusEvents.done ?? [];
  let donePending = Boolean(doneStatuses.includes(status) && !selfWritten
    && !(entry.handled ?? []).some(item => item.startsWith(`${entry.taskId}:completion:${revision}:`)));
  if (status !== lastStatus || donePending) {
    next.lastStatus = task.status;
    // Back to the status the queue wrote: no event, except that it ends an owner's pause.
    let statusEvent = null;
    if (selfWritten) statusEvent = null;
    else if (statusEvents.cancel.includes(status)) statusEvent = 'cancellation';
    else if (doneStatuses.includes(status)) statusEvent = 'completion';
    else if (statusEvents.pause.includes(status)) statusEvent = entry.paused ? null : 'pause';
    else if (entry.paused) statusEvent = 'resume';
    else if (waitingForDecision && asksToRun) statusEvent = 'owner_response';
    else if (waitingForDecision) next.reshow = true;
    // Keep the previous status until the new project is known. Withdrawing
    // the edit, cancelling or reassigning the row takes effect on the next poll.
    resumeAfterEdit = statusEvent === 'resume' && projectEdited;
    if (resumeAfterEdit && !stable) {
      next.lastStatus = entry.lastStatus;
      statusEvent = null;
    }
    // An owner answering a decision may only change the status, or also edit the input: the edit then
    // carries the response, with this status, once it has settled.
    let answers = waitingForDecision && asksToRun && ['owner_response', 'resume'].includes(statusEvent ?? '');
    if (inputChanged) next.pending = {
      ...entry.pending,
      answer: answers ? task.status : null,
    };
    if (inputChanged && statusEvent === 'owner_response') statusEvent = null;
    if (statusEvent === 'pause') next.paused = true;
    if (statusEvent === 'resume' || statusEvent === 'completion') next.paused = false;
    if (statusEvent) {
      // Counted per task: a second pause (or resume) at the same input revision is a new event, not a repeat.
      next.statusEvents = (entry.statusEvents ?? 0) + 1;
      let eventRevision = resumeAfterEdit ? revision + 1 : revision;
      events.push({
        kind: statusEvent,
        key: `${entry.taskId}:${statusEvent}:${eventRevision}:${status}:${next.statusEvents}`,
        revision: eventRevision,
        status: task.status,
        ...(statusEvent === 'resume' && inputChanged ? { settling: true } : {}),
        ...(statusEvent === 'resume' && answers && !inputChanged ? { answersDecision: true } : {}),
      });
    }
  }
  if (!inputChanged) {
    delete next.pending;
    // The owner took the edit back, and the status that came with it stands.
    if (entry.pending?.answer && status === lastStatus && !entry.paused) {
      next.statusEvents = (next.statusEvents ?? 0) + 1;
      events.push({
        kind: 'owner_response',
        key: `${entry.taskId}:owner_response:${revision}:${status}:${next.statusEvents}`,
        revision,
        status: entry.pending.answer,
      });
    }
  } else if (entry.pending?.fingerprint !== snapshot.fingerprint) {
    next.pending = {
      ...next.pending,
      fingerprint: snapshot.fingerprint,
      firstSeenAt: now,
    };
  } else if (stable) {
    let changed = changedFields(entry.inputValues, snapshot.values);
    let kind = waitingForDecision ? 'owner_response'
      : changed.length && changed.every(name => name === priorityField) ? 'priority'
        : 'requirement_change';
    next.revision = revision + 1;
    next.fingerprint = snapshot.fingerprint;
    next.inputValues = snapshot.values;
    let answer = next.pending?.answer;
    delete next.pending;
    let edit = {
      kind,
      key: `${entry.taskId}:input:${next.revision}:${snapshot.fingerprint}`,
      revision: next.revision,
      fingerprint: snapshot.fingerprint,
      changed,
      ...(answer ? { status: answer } : {}),
    };
    if (resumeAfterEdit || (returned && projectEdited)) events.unshift(edit);
    else events.push(edit);
  }
  if (returned) {
    next.statusEvents = (next.statusEvents ?? 0) + 1;
    // The work goes on only after a new project, a pause or an end that came with the return; an answer needs it to go on.
    let first = events.findLastIndex(event => ['pause', 'cancellation', 'completion'].includes(event.kind)
      || (projectEdited && event.fingerprint));
    events.splice(first + 1, 0, {
      kind: 'handoff_cancelled',
      key: `${entry.taskId}:handoff_cancelled:${revision}:${next.statusEvents}`,
      revision,
    });
  }
  return {
    events,
    entry: next,
  };
}

/**
 * Remember a delivered event key (bounded), so a retried poll does not deliver it again.
 * @param {import('./queue-journal.js').JournalEntry} entry
 * @param {string} key
 * @returns {import('./queue-journal.js').JournalEntry}
 */
export function markHandled(entry, key) {
  return {
    ...entry,
    handled: [...(entry.handled ?? []).filter(item => item !== key), key].slice(-HANDLED_KEYS_KEPT),
  };
}
