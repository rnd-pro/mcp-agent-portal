import crypto from 'node:crypto';
import path from 'node:path';

import { tryFileLock } from '../ops/file-lock.js';
import { createQueueJournal } from './queue-journal.js';
import { createClaimWriter, rowGuard } from './tracker-claim.js';
import {
  DEFAULT_FIELDS,
  fillTemplate,
  findTask,
  formatClaim,
  formatTrackerDate,
  mappedPatch,
  taskFromRow,
} from './tracker-rows.js';

/** @typedef {import('./task-sources.js').TrackerTaskSource} TrackerTaskSource */
/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */
/** @typedef {import('./tracker-rows.js').TrackerFieldMap} TrackerFieldMap */
/** @typedef {import('./queue-journal.js').JournalEntry} JournalEntry */

/** @typedef {'running' | 'waiting' | 'done' | 'failed' | 'unknown'} TrackerRunState */

/**
 * A run's state, optionally with what to write back once it finished.
 * @typedef {object} TrackerRunReport
 * @property {TrackerRunState} state
 * @property {string} [output] where the run's output lives (the mapped output field)
 * @property {string} [notification] result message for people (overrides the configured template)
 * @property {string} [kind] why a waiting run waits: 'decision' (a person must decide) or another wait
 * @property {string} [reason] what a waiting run waits for, shown to people
 */

/**
 * Runs claimed tasks. `start` must be idempotent per task id: after a crash the queue calls it again.
 * @typedef {object} TrackerDispatcher
 * @property {(task: TrackerTask) => Promise<{ sessionId: string }>} start
 * @property {(sessionId: string) => Promise<TrackerRunState | TrackerRunReport>} status
 */

/**
 * @typedef {object} TrackerAlert
 * @property {'tracker'} type
 * @property {string} message
 * @property {string} [taskId]
 * @property {string} reason
 */

/**
 * @typedef {object} TrackerQueueOptions
 * @property {TrackerTaskSource} source
 * @property {TrackerDispatcher} dispatcher
 * @property {string} workerId tasks assigned to this id are taken
 * @property {string} installationId tells installations sharing a worker id apart
 * @property {string} stateDir local journal and lock directory
 * @property {Partial<TrackerFieldMap>} [fields]
 * @property {string[]} [skipStatuses] statuses never taken (case-insensitive)
 * @property {string[]} [eligibleStatuses] when set, only these statuses are taken (case-insensitive)
 * @property {Record<string, string>} [claimedPatch] fields written once a claim is won
 * @property {Record<string, string>} [donePatch]
 * @property {Record<string, string>} [failedPatch]
 * @property {Record<string, string>} [waitingPatch] fields written while a run waits for a person's decision;
 *   claimedPatch is written again once it runs on
 * @property {import('./tracker-rows.js').TrackerDateFormat} [dateFormat] for the startedAt and finishedAt fields
 * @property {{ done?: string, failed?: string, waiting?: string, decision?: string }} [notifications] templates
 *   for the notification field; placeholders: {taskId} {owner} {sessionId} {reason}
 * @property {number} [concurrency] tasks this installation runs at once
 * @property {number} [leaseTtlMs] claim lifetime; renewed while the task runs
 * @property {number} [settleMs] wait before re-reading a written claim (sources without compareAndSet)
 * @property {number} [maxWriteLagMs] longest trusted time from reading a free row to the claim write completing
 * @property {(alert: TrackerAlert) => void} [onAlert]
 * @property {() => number} [now]
 * @property {(ms: number) => Promise<void>} [sleep]
 */

/**
 * @typedef {object} PollResult
 * @property {boolean} busy another process of this installation is polling the same source
 * @property {Array<{ taskId: string, rowKey: string, sessionId: string }>} claimed
 * @property {Array<{ taskId: string, state: string, reason?: string }>} finished
 * @property {Array<{ taskId: string, rowKey: string, reason: string, duplicateOf?: string }>} skipped
 */

const DEFAULT_SKIP_STATUSES = [
  'done',
  'draft',
  'rejected',
];

const DEFAULT_NOTIFICATIONS = {
  done: 'Done by {owner}: {sessionId}',
  failed: 'Failed: {reason}',
  waiting: 'Waiting: {reason}',
  decision: 'Needs decision: {reason}',
};

/**
 * @param {TrackerRunState | TrackerRunReport} value
 * @returns {TrackerRunReport}
 */
function runReport(value) {
  return typeof value === 'string' ? {
    state: value,
  } : value;
}

function emptyResult(busy = false) {
  return {
    busy,
    claimed: [],
    finished: [],
    skipped: [],
  };
}

/**
 * The tracker queue: picks tasks assigned to this worker from a shared task source, claims each so that no two
 * installations run it, runs it through the dispatcher and writes the stable task id and session id back.
 *
 * Claims: with `compareAndSet` a claim is one conditional write. Otherwise the queue follows Fischer's timed
 * mutual exclusion: read a free row, write the claim within `maxWriteLagMs`, wait `settleMs` (> maxWriteLagMs),
 * re-read; the claim is won only if the row still holds this claim's token. A claim whose write took longer
 * than `maxWriteLagMs` is not trusted and is withdrawn.
 *
 * Dedup: rows with the same stable task id are one task; only one row (the claimed or finished one, else the
 * first) is considered, and a task this installation finished is never taken again.
 * @param {TrackerQueueOptions} options
 */
export function createTrackerQueue(options) {
  let {
    source,
    dispatcher,
    workerId,
    installationId,
    stateDir,
    claimedPatch = {},
    donePatch = {},
    failedPatch = {},
    waitingPatch = {},
    dateFormat = 'iso',
    concurrency = 1,
    leaseTtlMs = 60 * 60_000,
    settleMs = 15_000,
    maxWriteLagMs = 5_000,
    onAlert = () => {},
    now = () => Date.now(),
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  } = options;
  if (!source || !dispatcher || !workerId || !installationId || !stateDir) {
    throw new Error('The tracker queue needs source, dispatcher, workerId, installationId and stateDir.');
  }
  // The claim cell stores the owner as one token (CLAIM_PATTERN), so an owner with whitespace could
  // never read back its own claim and would rewrite it on every poll.
  if (/\s/.test(`${workerId}@${installationId}`)) {
    throw new Error('The tracker queue workerId and installationId must not contain whitespace.');
  }
  if (!source.compareAndSet && settleMs <= maxWriteLagMs) {
    throw new Error('The tracker queue settleMs must exceed maxWriteLagMs for a source without compareAndSet.');
  }
  /** @type {TrackerFieldMap} */
  let fields = {
    ...DEFAULT_FIELDS,
    ...options.fields,
  };
  let skipStatuses = new Set((options.skipStatuses ?? DEFAULT_SKIP_STATUSES).map(status => status.toLowerCase()));
  let eligibleStatuses = options.eligibleStatuses
    ? new Set(options.eligibleStatuses.map(status => status.toLowerCase()))
    : null;
  let notifications = {
    ...DEFAULT_NOTIFICATIONS,
    ...options.notifications,
  };
  formatTrackerDate(0, dateFormat);
  let writtenFields = [...new Set([
    fields.id,
    fields.claim,
    fields.session,
    fields.startedAt,
    fields.finishedAt,
    fields.notification,
    fields.output,
    ...Object.keys(claimedPatch),
    ...Object.keys(donePatch),
    ...Object.keys(failedPatch),
    ...Object.keys(waitingPatch),
  ].filter(Boolean))];
  let owner = `${workerId}@${installationId}`;
  let sourceKey = crypto.createHash('sha256').update(source.id).digest('hex').slice(0, 12);
  let journal = createQueueJournal(path.join(stateDir, `${sourceKey}.json`));
  let lockPath = path.join(stateDir, `${sourceKey}.lock`);
  let alerted = new Set();

  function alert(reason, message, taskId) {
    let key = `${reason}:${taskId ?? ''}:${message}`;
    if (alerted.has(key)) return;
    alerted.add(key);
    onAlert({
      type: 'tracker',
      reason,
      message,
      taskId,
    });
  }

  async function readTasks() {
    let observedAt = now();
    let rows = await source.listRows();
    return {
      observedAt,
      tasks: rows.map(row => taskFromRow(source.id, row, fields)),
    };
  }

  function assignedHere(task) {
    return String(task.fields[fields.assignee] ?? '').trim().toLowerCase() === workerId.toLowerCase();
  }

  function claimIsLive(task) {
    return Boolean(task.claim && task.claim.expiresAt > now());
  }

  function takenHere(task) {
    let status = task.status.toLowerCase();
    if (skipStatuses.has(status)) return false;
    return !eligibleStatuses || eligibleStatuses.has(status);
  }

  function writeRow(task, patch) {
    return source.updateRow(task.rowKey, patch, rowGuard(task, fields));
  }

  let writeClaim = createClaimWriter({
    source,
    fields,
    owner,
    leaseTtlMs,
    settleMs,
    maxWriteLagMs,
    now,
    sleep,
    readTasks,
  });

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
        ...(state === 'done' ? donePatch : failedPatch),
        ...mappedPatch([
          [fields.finishedAt, formatTrackerDate(now(), dateFormat)],
          [fields.notification, message],
          ...(report.output ? [[fields.output, report.output]] : []),
        ]),
      });
    }
    journal.put({
      ...entry,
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

  async function dispatch(entry, task, result) {
    if (!task) {
      await finish(entry, task, 'failed', 'row_missing', result);
      return;
    }
    let sessionId;
    try {
      ({ sessionId } = await dispatcher.start({
        ...task,
        claimedStatus: entry.claimedStatus ?? task.status,
      }));
    } catch (error) {
      await finish(entry, task, 'failed', `dispatch_failed: ${error.message}`, result);
      return;
    }
    if (fields.session && task.sessionId !== sessionId) {
      await writeRow(task, {
        [fields.session]: sessionId,
      });
    }
    journal.put({
      ...entry,
      rowKey: task.rowKey,
      state: 'running',
      sessionId,
      updatedAt: now(),
    });
    result.claimed.push({
      taskId: entry.taskId,
      rowKey: task.rowKey,
      sessionId,
    });
  }

  // The claim cell value; a claim field shared with the notification field keeps the waiting note below it.
  function claimCell(entry, expiresAt) {
    let claim = formatClaim({
      owner,
      token: entry.token,
      expiresAt,
    });
    return fields.claim === fields.notification && entry.note ? `${claim}\n${entry.note}` : claim;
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
    }) : '';
    let updated = {
      ...entry,
      reported,
      note,
      updatedAt: now(),
    };
    let patch = {
      ...(decision ? waitingPatch : wasDecision ? claimedPatch : {}),
      ...(fields.notification === fields.claim ? {
        [fields.claim]: claimCell(updated, entry.expiresAt),
      } : mappedPatch([
        [fields.notification, note],
      ])),
    };
    await writeRow(task, patch);
    journal.put(updated);
    if (decision) alert('task_needs_decision', `Task ${entry.taskId} needs a decision: ${report.reason ?? 'see the board'}.`, entry.taskId);
    return updated;
  }

  async function renewClaim(entry, task) {
    if (!task) return;
    let current = task.claim;
    if (current && current.token !== entry.token && current.expiresAt > now()) {
      alert('claim_conflict', `Task ${entry.taskId} is claimed by ${current.owner} while ${owner} runs it.`, entry.taskId);
      return;
    }
    let renewDue = current?.token !== entry.token || entry.expiresAt - now() < leaseTtlMs / 2;
    if (!renewDue) return;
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
  }

  async function reconcileActive(tasks, result) {
    for (let entry of journal.active()) {
      let task = findTask(tasks, entry.taskId, entry.rowKey);
      if (entry.state === 'claimed') {
        await dispatch(entry, task, result);
        continue;
      }
      let report = runReport(await dispatcher.status(entry.sessionId ?? ''));
      if (report.state === 'running' || report.state === 'waiting') {
        await renewClaim(await reportProgress(entry, task, report), task);
        continue;
      }
      let reason = report.state === 'unknown' ? 'session_missing' : undefined;
      await finish(entry, task, report.state === 'done' ? 'done' : 'failed', reason, result, report);
    }
  }

  // One row per stable task id: the row this installation claimed, else a claimed row, else a finished row
  // (a re-published copy of a finished task stays a duplicate), else the first.
  function canonicalTasks(tasks, result) {
    let groups = new Map();
    for (let task of tasks.filter(assignedHere)) {
      if (!groups.has(task.taskId)) groups.set(task.taskId, []);
      groups.get(task.taskId).push(task);
    }
    let canonical = [];
    for (let [taskId, group] of groups) {
      let entry = journal.get(taskId);
      let chosen = group.find(task => task.rowKey === entry?.rowKey)
        ?? group.find(task => task.claim)
        ?? group.find(task => skipStatuses.has(task.status.toLowerCase()))
        ?? group[0];
      for (let task of group) {
        if (task === chosen) continue;
        result.skipped.push({
          taskId,
          rowKey: task.rowKey,
          reason: 'duplicate',
          duplicateOf: chosen.rowKey,
        });
      }
      canonical.push(chosen);
    }
    return canonical;
  }

  function skip(result, task, reason) {
    result.skipped.push({
      taskId: task.taskId,
      rowKey: task.rowKey,
      reason,
    });
  }

  async function claimNew(tasks, result) {
    let running = journal.active().length;
    for (let task of canonicalTasks(tasks, result)) {
      if (!takenHere(task)) continue;
      let entry = journal.get(task.taskId);
      if (entry) {
        if (entry.state === 'done' || entry.state === 'failed') skip(result, task, `already_${entry.state}`);
        continue;
      }
      if (!task.title) {
        skip(result, task, 'no_title');
        continue;
      }
      if (claimIsLive(task)) {
        skip(result, task, 'claimed');
        continue;
      }
      if (running >= concurrency) {
        skip(result, task, 'at_capacity');
        continue;
      }
      let { observedAt, tasks: freshTasks } = await readTasks();
      let fresh = findTask(freshTasks, task.taskId, task.rowKey);
      if (!fresh || !assignedHere(fresh) || !takenHere(fresh)) continue;
      if (claimIsLive(fresh)) {
        skip(result, fresh, 'claimed');
        continue;
      }
      let missing = source.fixedFields ? writtenFields.filter(name => !(name in fresh.fields)) : [];
      if (missing.length) {
        skip(result, fresh, 'missing_fields');
        alert('missing_fields', `The task source has no ${missing.join(', ')} field; nothing is claimed until it does.`);
        continue;
      }
      let { outcome, claim } = await writeClaim(fresh, observedAt);
      if (outcome !== 'won') {
        skip(result, fresh, `claim_${outcome}`);
        if (outcome === 'uncertain') {
          alert('claim_uncertain', `Claim write for task ${fresh.taskId} was too slow to trust; withdrawn.`, fresh.taskId);
        }
        continue;
      }
      /** @type {JournalEntry} */
      let claimed = {
        taskId: fresh.taskId,
        rowKey: fresh.rowKey,
        token: claim.token,
        state: 'claimed',
        claimedStatus: fresh.status,
        expiresAt: claim.expiresAt,
        updatedAt: now(),
      };
      journal.put(claimed);
      let startPatch = {
        ...claimedPatch,
        ...mappedPatch([
          [fields.startedAt, formatTrackerDate(now(), dateFormat)],
        ]),
      };
      let claimedTask = {
        ...fresh,
        claim,
      };
      if (Object.keys(startPatch).length) await writeRow(claimedTask, startPatch);
      running += 1;
      await dispatch(claimed, claimedTask, result);
    }
  }

  return {
    owner,
    /**
     * One pass: reconcile the tasks this installation runs (renew claims, write results back), then claim
     * new tasks up to `concurrency`.
     * @returns {Promise<PollResult>}
     */
    async poll() {
      let release = tryFileLock(lockPath, {
        staleMs: Math.max(30 * 60_000, settleMs * 10),
      });
      if (!release) return emptyResult(true);
      try {
        journal.reload();
        let result = emptyResult();
        let { tasks } = await readTasks();
        await reconcileActive(tasks, result);
        await claimNew(tasks, result);
        return result;
      } finally {
        release();
      }
    },
    /**
     * Drop the local record of a task, so a row with its id can be claimed again.
     * @param {string} taskId
     */
    forget(taskId) {
      journal.reload();
      journal.forget(taskId);
    },
  };
}
