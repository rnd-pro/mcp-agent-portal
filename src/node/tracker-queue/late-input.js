// Owner input that reaches a row after its task finished. It starts nothing: the row gets one line that says how to
// continue, below the text that is there, and loses that line once it is no longer true.
import { isFinished } from './continuation.js';
import { inputSnapshot, rebaselineInput } from './input-revision.js';
import { lateInputHint, withoutLateInputHint } from './review-stage.js';
import { shownOrRetried } from './tracker-acceptance.js';
import { DEFAULT_SKIP_STATUSES } from './tracker-continuity.js';

// Each one takes several requests, and the running tasks need the rate limit too.
const ROWS_PER_POLL = 5;

const HINTED_STATES = new Set([
  'done',
  'failed',
]);

/**
 * @param {object} context
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {string[]} context.inputFields
 * @param {string} [context.priorityField] a change of this field alone is no new input
 * @param {import('./task-sources.js').TrackerTaskSource} context.source
 * @param {{ pause: string[], cancel: string[], done: string[] }} context.statusEvents lower case
 * @param {string} context.startStatus the status that continues a finished task
 * @param {(status: string) => boolean} context.asksToRun
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {(task: object, patch: object) => Promise<void>} context.writeRow
 * @param {(task: import('./tracker-rows.js').TrackerTask) => boolean} context.assignedHere
 */
export function createLateInputHint(context) {
  let { fields, statusEvents, startStatus, asksToRun, source, journal, writeRow, assignedHere } = context;
  let inputFields = context.inputFields.filter(name => name !== context.priorityField);
  let silentStatuses = new Set([
    ...DEFAULT_SKIP_STATUSES,
    ...statusEvents.pause,
    ...statusEvents.cancel,
    ...statusEvents.done,
  ]);

  // Rows whose last write was refused go last, so they cannot take the places of the others in every poll.
  let refused = new Set();

  // The fingerprint of input the finished work did not see, or null when the row needs no hint.
  function lateInputOf(entry, task) {
    if (!HINTED_STATES.has(entry.state) || !entry.inputValues) return null;
    if (silentStatuses.has(task.status.toLowerCase()) || asksToRun(task.status)) return null;
    let snapshot = inputSnapshot(task.fields, inputFields);
    // The new baseline is not stored: the archive rules compare with the input the last run has read.
    return rebaselineInput(entry, snapshot, inputFields).fingerprint === snapshot.fingerprint ? null : snapshot.fingerprint;
  }

  /** @returns {Promise<boolean|undefined>} true when it asked the sheet for something */
  async function showOnRow(task) {
    let entry = journal.get(task.taskId);
    if (!fields.notification || !entry || !isFinished(entry)) return;
    if (!assignedHere(task) || task.claim) return;
    let late = lateInputOf(entry, task);
    let text = String(task.fields[fields.notification] ?? '');
    let own = withoutLateInputHint(text);
    // The text counts too: a write that got no answer may have left the line without a record of it.
    if (late === (entry.lateInput ?? null) && (late || own === text)) return;
    let shown = late ? [own, lateInputHint(startStatus)].filter(Boolean).join('\n') : own;
    let differs = shown !== text;
    if (differs && (!late || await (source.holdsText?.(task.rowKey, fields.notification) ?? true))) {
      await writeRow(task, {
        [fields.notification]: shown,
      });
    }
    journal.put({
      ...entry,
      lateInput: late ?? undefined,
    });
    return differs;
  }

  return {
    /** @param {import('./tracker-rows.js').TrackerTask[]} tasks rows whose task ID is there once */
    async show(tasks) {
      let asked = 0;
      let refusedLast = [...tasks].sort((a, b) => Number(refused.has(a.taskId)) - Number(refused.has(b.taskId)));
      for (let task of refusedLast) {
        let outcome = await shownOrRetried(`the hint about new input of task ${task.taskId}`, () => showOnRow(task));
        refused.delete(task.taskId);
        if (outcome === 'retry') refused.add(task.taskId);
        if (outcome) asked += 1;
        if (asked === ROWS_PER_POLL) return;
      }
    },
  };
}
