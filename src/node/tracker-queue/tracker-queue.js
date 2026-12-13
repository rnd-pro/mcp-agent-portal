import crypto from 'node:crypto';
import path from 'node:path';

import { tryFileLock } from '../ops/file-lock.js';
import { createQueueJournal } from './queue-journal.js';
import { createClaimWriter } from './tracker-claim.js';
import { createRowWriter } from './tracker-row-writes.js';
import { inputSnapshot } from './input-revision.js';
import { createTaskEvents } from './tracker-task-events.js';
import {
  DEFAULT_FIELDS,
  findTask,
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
 * @property {number|null} [revision] the input revision the run's result belongs to
 * @property {string} [output] where the run's output lives (the mapped output field)
 * @property {string} [notification] result message for people (overrides the configured template)
 * @property {string} [kind] why a waiting run waits: 'decision' (a person must decide) or another wait
 * @property {string} [reason] what a waiting run waits for, shown to people
 */

/**
 * Runs claimed tasks. `start` must be idempotent per task id: after a crash the queue calls it again. The
 * optional `applyEvent` (a logical event of a running task, idempotent per event key) and `delivered` (the
 * result is on the row) let a dispatcher follow the task; without them it sees only ready tasks and results.
 * @typedef {object} TrackerDispatcher
 * @property {(task: TrackerTask & {revision?: number, fingerprint?: string}) => Promise<{ sessionId: string }>} start
 * @property {(sessionId: string) => Promise<TrackerRunState | TrackerRunReport>} status
 * @property {(sessionId: string, task: TrackerTask, event: import('./input-revision.js').TaskEvent) => Promise<{ note?: string }>} [applyEvent]
 * @property {(delivery: {taskId: string, sessionId: string|null, revision: number|null, state: string, output: string|null}) => Promise<void>|void} [delivered]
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
 * @property {string[]} [contextFields] row fields that are part of the task input (as the dispatcher reads them)
 * @property {Record<string, string>} [cardFields] row fields mapped onto card fields, also part of the input
 * @property {string[]} [inputFields] the task input fields; default: title, description, contextFields, cardFields
 * @property {{ pause?: string[], cancel?: string[] }} [statusEvents] existing statuses that pause or cancel a
 *   running task (case-insensitive); leaving a pause status resumes it
 * @property {number} [coalesceMs] how long an input edit must stay unchanged before it becomes a revision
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
 * @property {Array<{ taskId: string, kind: string, revision: number }>} events logical events delivered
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
    events: [],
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
    coalesceMs = 60_000,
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

  let { writeRow, withWrittenStatus, finish, reportProgress, renewClaim, acknowledge, release } = createRowWriter({
    source,
    fields,
    owner,
    journal,
    patches: {
      claimed: claimedPatch,
      done: donePatch,
      failed: failedPatch,
      waiting: waitingPatch,
    },
    notifications,
    dateFormat,
    leaseTtlMs,
    alert,
    onDelivered: delivery => dispatcher.delivered?.(delivery),
    now,
  });
  let { inputFields, applyTaskEvents, revisionVerified } = createTaskEvents({
    dispatcher,
    fields,
    writtenFields,
    options,
    coalesceMs,
    owner,
    journal,
    assignedHere,
    acknowledge,
    release,
    now,
  });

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
        revision: entry.revision ?? 1,
        fingerprint: entry.fingerprint ?? null,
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

  async function reconcileActive(tasks, result) {
    for (let active of journal.active()) {
      let task = findTask(tasks, active.taskId, active.rowKey);
      if (active.state === 'claimed') {
        await dispatch(active, task, result);
        continue;
      }
      let entry = await applyTaskEvents(active, task, result);
      if (entry.state !== 'running') continue;
      // A task the owner paused keeps its claim and the pause acknowledgement until it resumes.
      if (entry.paused) {
        await renewClaim(entry, task);
        continue;
      }
      let report = runReport(await dispatcher.status(entry.sessionId ?? ''));
      if (report.state === 'done' && !revisionVerified(entry, task, report)) {
        alert('stale_result', `Task ${entry.taskId}: the result of revision ${report.revision ?? '?'} is not returned; the row is at revision ${entry.revision ?? 1}${entry.pending ? ' with an edit settling' : ''}.`, entry.taskId);
        report = {
          state: 'running',
        };
      }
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
      // A task released by a reassignment is claimed afresh when it comes back (a new ownership check).
      let entry = journal.get(task.taskId);
      if (entry && entry.state !== 'released') {
        if (['done', 'failed', 'cancelled'].includes(entry.state)) skip(result, task, `already_${entry.state}`);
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
      // The claim takes the task at the input revision the row states now.
      let snapshot = inputSnapshot(fresh.fields, inputFields);
      let startPatch = {
        ...claimedPatch,
        ...mappedPatch([
          [fields.startedAt, formatTrackerDate(now(), dateFormat)],
        ]),
      };
      /** @type {JournalEntry} */
      let claimed = withWrittenStatus({
        ...(entry ? { handled: entry.handled } : {}),
        taskId: fresh.taskId,
        rowKey: fresh.rowKey,
        token: claim.token,
        state: 'claimed',
        claimedStatus: fresh.status,
        lastStatus: fresh.status,
        revision: (entry?.revision ?? 0) + (entry?.fingerprint === snapshot.fingerprint ? 0 : 1),
        fingerprint: snapshot.fingerprint,
        inputValues: snapshot.values,
        expiresAt: claim.expiresAt,
        updatedAt: now(),
      }, startPatch);
      journal.put(claimed);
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
