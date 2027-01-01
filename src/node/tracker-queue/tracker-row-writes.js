// What the tracker queue writes back to a claimed row: progress (waiting, running again), claim renewal,
// acknowledgements of logical events, the release of a task that left this worker, and the result.
// Every write records the status it wrote, so the queue never takes its own status update for an event.
import { isDeepStrictEqual } from 'node:util';

import { CANCELLED_STAGE, CLAIMED_STAGE, DONE_STAGE, PAUSED_STAGE, RELEASED_STAGE } from './owner-stage.js';
import { isNewAnswer, noteWith, standingAnswer } from './row-answer.js';
import { createEndStatus } from './automatic-done.js';
import { endStageOf, lateInputHintRemoval, withReviewLine } from './review-stage.js';
import { resultEvidence } from './archived-tasks.js';
import { rowGuard } from './tracker-claim.js';
import { rowReceipt } from './tracker-continuity.js';
import { joinQuestions } from './tracker-reports.js';
import { commitIdPatch, fillTemplate, formatClaim, mappedPatch, progressCell, timeCell } from './tracker-rows.js';

const REPEAT = {
  repeat: true,
};

function reportedState(report) {
  return report.state === 'waiting' ? `waiting:${report.kind ?? ''}:${report.reason ?? ''}` : 'running';
}

function shownOf(report, previous = {}) {
  return {
    progress: report.progress ?? previous.progress,
    stage: report.stage ?? previous.stage,
  };
}

function sameShown(shown, previous = {}) {
  return shown.progress === previous.progress && shown.stage === previous.stage;
}

// Only the progress and stage that differ from what the row last showed.
function progressPatch(source, fields, shown, previous = {}) {
  return mappedPatch([
    ...(shown.progress !== undefined && shown.progress !== previous.progress ? [[fields.progress, progressCell(source, shown.progress)]] : []),
    ...(shown.stage !== undefined && shown.stage !== previous.stage ? [[fields.stage, shown.stage]] : []),
  ]);
}

/**
 * @param {object} context
 * @param {import('./task-sources.js').TrackerTaskSource} context.source
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {string[]} [context.guardFields]
 * @param {string} context.owner
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {{ claimed: Record<string, string>, done: Record<string, string>, failed: Record<string, string>, waiting: Record<string, string> }} context.patches
 * @param {ReturnType<typeof import('./tracker-checked-writes.js').createCheckedWrites>['write']} context.writeChecked
 * @param {boolean} [context.endAwaitsReview] the end status waits for the owner's review
 * @param {{ done?: string[] }} [context.statusEvents] configured done statuses of the installation
 * @param {(status: string) => boolean} [context.asksToRun] whether a status is a start status
 * @param {(status: string) => boolean} [context.ownerAsksToRun] whether it is one the queue does not write itself
 * @param {Record<string, string>} context.notifications
 * @param {import('./tracker-rows.js').TrackerDateFormat} context.dateFormat
 * @param {number} context.leaseTtlMs
 * @param {(reason: string, message: string, taskId?: string) => void} context.alert
 * @param {(delivery: {taskId: string, sessionId: string|null, revision: number|null, state: string, output: string|null}) => Promise<void>|void} context.onDelivered
 * @param {() => number} context.now
 * @returns {{
 *   writeRow: (task: object, patch: object, options?: object) => Promise<void>,
 *   withWrittenStatus: (entry: object, patch: object) => object, claimCell: (entry: object, expiresAt: number) => string,
 *   finish: (entry: object, task: object|null, state: string, reason: string|undefined, result: object, report?: object) => Promise<void>,
 *   recoverDelivery: (entry: object, task: object, result: object) => Promise<'done'|'hold'|'retry'>,
 *   complete: (entry: object, state: string, result: object, options: object) => Promise<void>,
 *   reportProgress: (entry: object, task: object, report: object) => Promise<object>,
 *   renewClaim: (entry: object, task: object|null) => Promise<'renewed'|'current'|'conflict'|'missing'>,
 *   acknowledge: (entry: object, task: object, note: string, edited: boolean) => Promise<object>,
 *   reportPause: (entry: object, task: object) => Promise<object>, claimedShown: (continued?: boolean) => object,
 *   claimStartPatch: (task: object, shown: object) => object,
 *   release: (entry: object, task: object, state: string, message: string, needsOwner?: boolean) => Promise<object>,
 *   snapshotPatch: (shown: object) => object, finishedPatch: () => object
 * }}
 */
export function createRowWriter(context) {
  let { source, fields, owner, journal, patches, notifications, dateFormat, leaseTtlMs, alert, onDelivered, now } = context;
  let endAwaitsReview = Boolean(context.endAwaitsReview);
  let endStatus = createEndStatus({
    field: fields.status,
    patches,
    endAwaitsReview,
    statusEvents: context.statusEvents,
    asksToRun: status => Boolean(context.asksToRun?.(status)),
  });

  // `options.repeat`: the caller records the patch as shown, so an unconfirmed or displaced write is repeated later.
  async function writeRow(task, patch, options) {
    let guard = rowGuard(task, fields, context.guardFields);
    await context.writeChecked(task, patch, guard, options);
    for (let name of Object.keys(guard)) {
      if (typeof patch[name] === 'string') task.fields[name] = patch[name];
    }
    // What reads the task later in this poll must not take the queue's own status for the edit of a person.
    if (fields.status && typeof patch[fields.status] === 'string') task.status = patch[fields.status].trim();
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

  function timePatch(field) {
    return field ? {
      [field]: timeCell(source, now(), dateFormat),
    } : {};
  }

  function lastUpdatePatch() {
    return timePatch(fields.lastUpdate);
  }

  function finishedPatch() {
    return timePatch(fields.finishedAt);
  }

  function snapshotPatch(shown) {
    return {
      ...progressPatch(source, fields, shown),
      ...lastUpdatePatch(),
    };
  }

  let deliveryFields = [...(context.guardFields ?? []), fields.stage];

  async function recoverDelivery(entry, task, result) {
    let { delivery, ...original } = entry;
    let observed = rowReceipt(task, fields, deliveryFields);
    if (task.claim && observed === delivery.before && entry.state === 'running') {
      journal.put(original);
      return 'retry';
    }
    if (task.claim || observed !== delivery.receipt) return 'hold';
    await complete({ ...original, answeredKey: delivery.answeredKey ?? original.answeredKey }, delivery.state, result, {
      output: delivery.outputField ? task.fields[delivery.outputField] : null,
      delivered: true,
      accepted: delivery.accepted,
      statusKept: delivery.statusKept,
      shown: delivery.state === 'done' ? { progress: 100, stage: endStageOf(Boolean(delivery.review)) } : entry.shown,
    });
    return 'done';
  }

  async function finish(entry, task, state, reason, result, report = {}) {
    let ownsClaim = task && task.claim?.token === entry.token;
    let end = ownsClaim ? endStatus.decide(entry, task, state, report) : { accepted: false, statusKept: false };
    let { accepted, statusKept } = end;
    let output = ownsClaim ? endStatus.output(report, end, task) : report.output;
    let awaits = state === 'done' && endAwaitsReview && !accepted;
    let shown = state === 'done'
      ? { progress: 100, stage: endStageOf(awaits) }
      : { progress: entry.shown?.progress, stage: `Failed: ${reason ?? report.reason ?? 'run failed'}` };
    if (ownsClaim) {
      let message = awaits
        ? withReviewLine(notifications.review, report.notification)
        : report.notification ?? fillTemplate(notifications[state], {
          taskId: entry.taskId,
          owner,
          sessionId: entry.sessionId ?? '',
          reason: reason ?? 'run failed',
        });
      // An answer of the last turn that no poll has shown yet goes to the row with the result.
      let answer = isNewAnswer(entry, report.answer) ? report.answer : null;
      let answeredKey = answer?.key ?? entry.answeredKey;
      // The claim is cleared first, so a claim field shared with the notification field ends up holding the message.
      let patch = {
        [fields.claim]: '',
        ...endStatus.patch(state, end),
        ...finishedPatch(),
        ...commitIdPatch(task, fields, report.commitId),
        ...mappedPatch([
          [fields.notification, noteWith(message, answer?.text)],
          ...(output ? [[fields.output, output]] : []),
        ]),
        ...progressPatch(source, fields, shown, entry.shown),
        ...lastUpdatePatch(),
      };
      // The row may have been updated even if the sender never receives the acknowledgement.
      journal.put({
        ...entry,
        delivery: {
          state,
          ...(awaits ? { review: true } : {}),
          ...(accepted ? { accepted } : {}),
          ...(statusKept ? { statusKept } : {}),
          answeredKey,
          before: rowReceipt(task, fields, deliveryFields),
          receipt: rowReceipt(task, fields, deliveryFields, patch),
          evidence: resultEvidence(task, patch, [fields.notification, fields.output, fields.commitId]),
          ...(output && fields.output ? { outputField: fields.output } : {}),
        },
      });
      try {
        await writeRow(task, patch);
      } catch (error) {
        if (error.code === 'row_changed') journal.put(entry);
        throw error;
      }
      entry = {
        ...entry,
        answeredKey,
      };
    }
    await complete(entry, state, result, {
      reason,
      output: output ?? reason ?? null,
      delivered: ownsClaim,
      accepted,
      statusKept,
      shown: ownsClaim ? shown : entry.shown,
    });
  }

  async function complete(entry, state, result, { output, delivered, shown, accepted = false, statusKept = false, reason = undefined }) {
    if (delivered) {
      try {
        await onDelivered({
          taskId: entry.taskId,
          sessionId: entry.sessionId ?? null,
          revision: entry.revision ?? null,
          state,
          output,
        });
      } catch (error) {
        if (error.code === 'generation_fenced') throw error;
        alert('delivery_not_recorded', `Task ${entry.taskId}: the result is on the row, but recording its delivery failed: ${error.message}`, entry.taskId);
      }
    }
    journal.put({
      ...withWrittenStatus(entry, endStatus.patch(state, { accepted, statusKept })),
      state,
      ...(accepted ? { accepted } : {}),
      ...(reason ? { reason } : {}),
      shown,
      updatedAt: now(),
    });
    result.finished.push({
      taskId: entry.taskId,
      state,
      ...(reason ? { reason } : {}),
    });
    // Completion event: alert plugins on both outcomes, so whoever submitted the task resumes on it.
    if (state === 'failed') alert('task_failed', `Task ${entry.taskId} failed: ${reason ?? 'run failed'}.`, entry.taskId);
    else if (!accepted || entry.doneTold !== (entry.revision ?? 1)) alert('task_done', `Task ${entry.taskId} is done${output ? `: ${output}` : ''}.`, entry.taskId);
  }

  // Running and waiting runs report their state to the row once per change: a decision wait writes
  // waitingPatch and alerts, other waits only a note, and running again clears the note. The last answer to the owner
  // stands below the note.
  // A changed state or snapshot (progress, stage) is one write with its note or status; the last update follows it.
  // A start status of the owner gives way to the state of the run. The journal already holds the events of this poll,
  // so a stop behind the write repeats none.
  async function reportProgress(entry, task, report) {
    let waiting = report.state === 'waiting';
    let reported = reportedState(report);
    if (!task || task.claim?.token !== entry.token) return entry;
    let decision = waiting && report.kind === 'decision';
    let atStart = Boolean(context.ownerAsksToRun?.(task.status));
    // An edit that still settles may answer the question together with the start status.
    let asksStill = atStart && decision && !entry.pending && Boolean(patches.waiting[fields.status]);
    let runsOn = atStart && !decision && Boolean(report.working && patches.claimed[fields.status]);
    let stateChanged = (entry.reported ?? 'running') !== reported || Boolean(entry.reshow) || asksStill;
    let shown = shownOf(report, entry.shown);
    let shownChanged = !sameShown(shown, entry.shown);
    let isNew = isNewAnswer(entry, report.answer);
    let standing = standingAnswer(entry, report, decision);
    let answerChanged = isNew || standing.answerText !== entry.answerText;
    let besideChanged = !isDeepStrictEqual(standing.answerBeside, entry.answerBeside);
    if (!stateChanged && !shownChanged && !answerChanged && !besideChanged && !runsOn) return entry;
    // A question stays announced while other questions come and go, and while a turn runs in between.
    let unannounced = (report.questions ?? []).filter(question => !entry.announced?.includes(question.key));
    let patch = {};
    let updated = {
      ...entry,
      ...standing,
      shown,
      ...(decision && report.questions ? { announced: report.questions.map(question => question.key) } : {}),
      updatedAt: now(),
    };
    delete updated.reshow;
    let goesOn = runsOn || (stateChanged && String(entry.reported ?? '').startsWith('waiting:decision:'));
    let statusPatch = decision ? (stateChanged ? patches.waiting : {}) : goesOn ? patches.claimed : {};
    updated = withWrittenStatus(updated, statusPatch);
    Object.assign(patch, statusPatch);
    if (stateChanged || answerChanged) {
      let note = waiting ? fillTemplate(notifications[decision ? 'decision' : 'waiting'], {
        taskId: entry.taskId,
        owner,
        sessionId: entry.sessionId ?? '',
        reason: report.reason ?? report.kind ?? 'waiting',
      }) + (report.hint ? `\n${report.hint}` : '') : '';
      updated = {
        ...updated,
        reported,
        note: noteWith(note, standing.answerText),
        ...(isNew ? { answeredKey: report.answer.key } : {}),
      };
      Object.assign(patch, notePatch(updated));
    }
    if (shownChanged) Object.assign(patch, progressPatch(source, fields, shown, entry.shown));
    if (Object.keys(patch).length) {
      Object.assign(patch, lastUpdatePatch());
      let text = patch[fields.notification];
      if (decision && stateChanged && text && text !== task.fields[fields.notification]) {
        journal.put({ ...entry, asking: { entry: updated, text } });
      }
      await writeRow(task, patch, REPEAT);
    }
    journal.put(updated);
    if (decision && stateChanged && (unannounced.length || !report.questions)) {
      let asked = joinQuestions(unannounced.map(question => question.text)) || report.reason;
      alert('task_needs_decision', `Task ${entry.taskId} needs a decision: ${asked ?? 'see the board'}.`, entry.taskId);
    }
    return updated;
  }

  // The stage a run shows while the queue does not ask the dispatcher, such as the owner's pause.
  async function reportStage(entry, task, shown) {
    if (!task || task.claim?.token !== entry.token || sameShown(shown, entry.shown)) return entry;
    let patch = {
      ...progressPatch(source, fields, shown, entry.shown),
      ...lastUpdatePatch(),
    };
    if (Object.keys(patch).length) await writeRow(task, patch, REPEAT);
    let updated = {
      ...entry,
      shown,
      updatedAt: now(),
    };
    journal.put(updated);
    return updated;
  }

  function reportPause(entry, task) {
    let resuming = entry.pending
      && task.status.toLowerCase() !== String(entry.lastStatus ?? '').toLowerCase();
    let stage = resuming ? 'Waiting for the project edit to settle before resuming' : PAUSED_STAGE;
    return reportStage(entry, task, { progress: entry.shown?.progress, stage });
  }

  // A task that continues keeps the progress its row shows.
  function claimedShown(continued = false) {
    return continued ? { stage: CLAIMED_STAGE } : { progress: 0, stage: CLAIMED_STAGE };
  }

  // The start date is the first start: a row that has one keeps it.
  function claimStartPatch(task, shown) {
    let started = String(task.fields[fields.startedAt] ?? '').trim();
    return {
      ...lateInputHintRemoval(task.fields, fields.notification),
      ...patches.claimed,
      ...(started ? {} : timePatch(fields.startedAt)),
      ...snapshotPatch(shown),
    };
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
      ...lastUpdatePatch(),
    }, REPEAT);
    journal.put({
      ...entry,
      rowKey: task.rowKey,
      expiresAt,
      updatedAt: now(),
    });
    return 'renewed';
  }

  /**
   * Acknowledge a logical event on the row (the notification note; the claim stays on the first line). The receipt
   * for an edit of the row replaces the last answer to the owner, any other one stands above it.
   * @param {object} entry
   * @param {object} task
   * @param {string} note
   * @param {boolean} edited
   * @returns {Promise<object>} the entry with the note
   */
  async function acknowledge(entry, task, note, edited) {
    let answerText = edited ? undefined : entry.answerText;
    let updated = {
      ...entry,
      answerText,
      answerBeside: edited ? undefined : entry.answerBeside,
      note: noteWith(note, answerText),
      updatedAt: now(),
    };
    if (task.claim?.token === entry.token) await writeRow(task, notePatch(updated), REPEAT);
    return updated;
  }

  /**
   * The task left this worker (reassigned) or was cancelled/completed by the owner: clear the claim so the next
   * owner can take the row, leave the owner's status, and keep the entry so its result is fenced.
   * @param {object} entry
   * @param {object} task
   * @param {'released'|'cancelled'|'done'} state
   * @param {string} message
   * @param {boolean} [needsOwner] the row waits for its owner (a missing group, an unrecognised card)
   * @returns {Promise<object>}
   */
  async function release(entry, task, state, message, needsOwner = false) {
    let waitingForGroup = needsOwner ? patches.waiting[fields.status] || 'Waiting for user' : null;
    let shown = {
      progress: state === 'done' ? 100 : entry.shown?.progress,
      stage: waitingForGroup ? message
        : state === 'cancelled' ? CANCELLED_STAGE
          : state === 'done' ? DONE_STAGE
            : RELEASED_STAGE,
    };
    if (task.claim?.token === entry.token) {
      await writeRow(task, {
        [fields.claim]: '',
        ...(waitingForGroup ? { ...patches.waiting, [fields.status]: waitingForGroup } : {}),
        ...mappedPatch([
          [
            fields.notification || (waitingForGroup ? fields.claim : ''),
            noteWith(message, state === 'released' ? entry.answerText : ''),
          ],
        ]),
        ...progressPatch(source, fields, shown, entry.shown),
        ...lastUpdatePatch(),
      }, REPEAT);
    }
    let updated = {
      ...entry,
      state,
      ...(waitingForGroup ? { waitingForGroup } : {}),
      reason: message,
      shown: task.claim?.token === entry.token ? shown : entry.shown,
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
    recoverDelivery,
    complete,
    reportProgress,
    renewClaim,
    acknowledge,
    reportPause,
    claimedShown,
    claimStartPatch,
    release,
    snapshotPatch,
    finishedPatch,
  };
}
