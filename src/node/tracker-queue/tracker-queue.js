import crypto from 'node:crypto';
import path from 'node:path';

import { tryFileLock } from '../ops/file-lock.js';
import { hostAgentBudget } from '../../../packages/agent-pool-mcp/src/runner/host-admission.js';
import { createQueueJournal } from './queue-journal.js';
import { reportDisplacedWrite } from './displaced-writes.js';
import { ownerStageOf } from './owner-stage.js';
import { claimedRow, createClaimWriter, ownerFields } from './tracker-claim.js';
import { createArchivedTasks } from './archived-tasks.js';
import { createArtifactColumn } from './artifact-column.js';
import { canonicalTasks } from './canonical-rows.js';
import { createCheckedWrites, RETRY_CODES } from './tracker-checked-writes.js';
import { createTrackerHistory } from './tracker-history.js';
import { createRowCheck } from './row-collisions.js';
import { createRowWriter } from './tracker-row-writes.js';
import { createContinuation, isFinished } from './continuation.js';
import { createRedeliver } from './redeliver.js';
import { createTrackerAlert } from './tracker-alert.js';
import { FINGERPRINT_VERSION, inputSnapshot, isDecision } from './input-revision.js';
import { createTaskEvents } from './tracker-task-events.js';
import { emptyResult, runReport } from './tracker-reports.js';
import { createAmendment } from './tracker-amendment.js';
import {
  DEFAULT_SKIP_STATUSES,
  PAUSED_STATUS,
  adoptClaimIntent,
  createClaimIntents,
  fencedDispatcher,
  fencedSource,
  rowReceipt,
} from './tracker-continuity.js';
import {
  DEFAULT_FIELDS,
  DEFAULT_NOTIFICATIONS,
  TASK_NUMBER_COLUMN,
  findTask,
  formatTrackerDate,
  taskFromRow,
  writtenFieldNames,
} from './tracker-rows.js';

/** @typedef {import('./task-sources.js').TrackerTaskSource} TrackerTaskSource */
/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */
/** @typedef {import('./tracker-rows.js').TrackerFieldMap} TrackerFieldMap */
/** @typedef {import('./queue-journal.js').JournalEntry} JournalEntry */
/** @typedef {import('./tracker-reports.js').TrackerRunState} TrackerRunState */
/** @typedef {import('./tracker-reports.js').TrackerRunReport} TrackerRunReport */

/**
 * Runs claimed tasks. `start` must be idempotent per task id: after a crash the queue calls it again. The
 * optional `applyEvent` (a logical event of a running task, idempotent per event key) and `delivered` (the
 * result is on the row) let a dispatcher follow the task; without them it sees only ready tasks and results.
 * `locate` finds the card that already holds a task; `problem` says why no single card can be named. A task that
 * continues starts with the `cardId` to continue and a higher `revision` when its card must take the row again;
 * `asksToRun` says the owner set a start status.
 * @typedef {object} TrackerDispatcher
 * @property {(task: TrackerTask & {revision?: number, fingerprint?: string, cardId?: string|null, asksToRun?: boolean}) => Promise<{ sessionId: string }>} start
 * @property {(task: TrackerTask, sessionId?: string) => {card: import('./continuation.js').HeldCard|null, problem: string|null}} [locate]
 * @property {(sessionId: string, task?: TrackerTask, state?: {settling: boolean, asked: boolean}) => Promise<TrackerRunState | TrackerRunReport>} status
 * @property {(sessionId: string, task: TrackerTask, event: import('./input-revision.js').TaskEvent) => Promise<{ note?: string, stillOpen?: boolean }>} [applyEvent]
 * @property {(delivery: {taskId: string, sessionId: string|null, revision: number|null, state: string, output: string|null}) => Promise<void>|void} [delivered]
 * @property {() => (task: TrackerTask) => import('../../../types/artifacts.d.ts').CardArtifact[]|null} [artifactLookup] reads
 *   the cards once and answers the results of any task: none without a card, null when its card is not clear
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
 * @property {import('./tracker-rows.js').TrackerDateFormat} [dateFormat] for the startedAt, finishedAt and lastUpdate fields
 * @property {{ done?: string, failed?: string, waiting?: string, decision?: string }} [notifications] templates
 *   for the notification field; placeholders: {taskId} {owner} {sessionId} {reason}
 * @property {string[]} [contextFields] row fields that are part of the task input (as the dispatcher reads them)
 * @property {Record<string, string>} [cardFields] row fields mapped onto card fields, also part of the input
 * @property {import('./artifact-column.js').ArtifactColumnSettings|null} [artifacts] the column that shows the remote
 *   results of a task on both tabs; off without it
 * @property {string[]} [inputFields] the task input fields; default: title, description, contextFields, cardFields
 * @property {{ pause?: string[], cancel?: string[], done?: string[] }} [statusEvents] existing statuses that pause,
 *   cancel or complete a running task (case-insensitive); leaving a pause status resumes it
 * @property {number} [coalesceMs] how long an input edit must stay unchanged before it becomes a revision
 * @property {number} [concurrency] optional ceiling for installations sharing a worker id
 * @property {() => {limit: number, available: number}} [readBudget] current host admission capacity
 * @property {number} [leaseTtlMs] claim lifetime; renewed while the task runs
 * @property {number} [settleMs] wait before re-reading a written claim (sources without compareAndSet)
 * @property {number} [maxWriteLagMs] longest trusted time from reading a free row to the claim write completing
 * @property {() => boolean} [claimsHeld] read before each new claim: while true no ready task is claimed and a claim
 *   left from before a restart is still adopted; running tasks keep their claims and write their results. A pause
 *   that arrives during a poll may still let the claim being taken at that moment through.
 * @property {() => boolean} [startsHeld] read before each dispatch: while true no claimed task is started. The claim
 *   stays in the journal and the next poll without the hold starts it. A runtime drain sets it with `claimsHeld`.
 * @property {(alert: TrackerAlert) => void} [onAlert]
 * @property {import('./tracker-continuity.js').RuntimeFence|null} [fence] the runtime generation fence: once a newer
 *   generation owns the state, this queue polls no more and every row write is refused
 * @property {() => number} [now]
 * @property {(ms: number) => Promise<void>} [sleep]
 */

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
 * first) is considered. A task this installation finished is taken again, on the same card, only after its owner
 * set a start status (continuation.js).
 * @param {TrackerQueueOptions} options
 * @returns {{ owner: string, amendInput: ReturnType<typeof createAmendment>,
 *   redeliver: ReturnType<typeof createRedeliver>, poll: () => Promise<import('./tracker-reports.js').PollResult>,
 *   forget: (taskId: string) => void }}
 */
export function createTrackerQueue(options) {
  let {
    workerId,
    installationId,
    stateDir,
    claimedPatch = {},
    donePatch = {},
    failedPatch = {},
    waitingPatch = {},
    dateFormat = 'iso',
    coalesceMs = 60_000,
    concurrency = Infinity,
    readBudget = hostAgentBudget,
    leaseTtlMs = 60 * 60_000,
    settleMs = 15_000,
    maxWriteLagMs = 5_000,
    onAlert = () => {},
    now = () => Date.now(),
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    fence = null,
    claimsHeld = () => false,
    startsHeld = () => false,
  } = options;
  let source = options.source ? fencedSource(options.source, fence) : options.source;
  if (!source || !options.dispatcher || !workerId || !installationId || !stateDir) {
    throw new Error('The tracker queue needs source, dispatcher, workerId, installationId and stateDir.');
  }
  if (options.concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 0)) {
    throw new Error('The tracker queue concurrency ceiling must be a non-negative integer.');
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
  let skipStatuses = new Set([
    ...(options.skipStatuses ?? DEFAULT_SKIP_STATUSES).map(status => status.toLowerCase()),
    PAUSED_STATUS,
  ]);
  let eligibleStatuses = options.eligibleStatuses
    ? new Set(options.eligibleStatuses.map(status => status.toLowerCase()))
    : null;
  let notifications = {
    ...DEFAULT_NOTIFICATIONS,
    ...options.notifications,
  };
  formatTrackerDate(0, dateFormat);
  let writtenFields = writtenFieldNames(fields, [
    claimedPatch,
    donePatch,
    failedPatch,
    waitingPatch,
  ]);
  let guardFields = ownerFields(options);
  let owner = `${workerId}@${installationId}`;
  let sourceKey = crypto.createHash('sha256').update(source.id).digest('hex').slice(0, 12);
  let dispatcher = fencedDispatcher(options.dispatcher, fence);
  let journal = createQueueJournal(path.join(stateDir, `${sourceKey}.json`), fence);
  let lockPath = path.join(stateDir, `${sourceKey}.lock`);
  function sendAlert(event) {
    fence?.assertCurrent('send a tracker alert');
    onAlert(event);
  }
  let alert = createTrackerAlert(sendAlert);
  let identity = {
    id: fields.id,
    number: options.cardFields?.taskNumber ?? TASK_NUMBER_COLUMN,
  };
  function reportDisplaced(taskId, report) {
    reportDisplacedWrite({
      stateDir,
      taskId,
      report,
      onAlert: sendAlert,
      now,
    });
  }
  let checked = createCheckedWrites({
    source, fields, identity, journal, alert,
    reportDisplaced,
    onDelivered: delivery => dispatcher.delivered?.(delivery),
  });
  let history = createTrackerHistory({
    source, fields, identity, journal, alert,
  });
  let rowCheck = createRowCheck({
    filePath: path.join(stateDir, `${sourceKey}.row-memory.json`),
    identity,
    fields,
    alert,
    now,
    assertCurrent: reason => fence?.assertCurrent(reason),
  });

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

  // A finished task needs its owner's request on top of an eligible status.
  function mayStart(task, entry) {
    return assignedHere(task) && takenHere(task) && (!isFinished(entry) || reopens(task, entry));
  }

  let {
    writeRow, withWrittenStatus, finish, reportProgress, reportPause, claimedShown, claimStartPatch,
    renewClaim, acknowledge, release, snapshotPatch, finishedPatch, recoverDelivery, complete,
  } = createRowWriter({
    writeChecked: checked.write,
    source, fields, guardFields, owner, journal, notifications, dateFormat, leaseTtlMs, alert, now,
    patches: {
      claimed: claimedPatch,
      done: donePatch,
      failed: failedPatch,
      waiting: waitingPatch,
    },
    onDelivered: delivery => dispatcher.delivered?.(delivery),
  });
  let { asksToRun, reopens, noteStatusLeft, continuationOf } = createContinuation({
    dispatcher, fields, journal, eligibleStatuses,
  });
  let ownStatuses = new Set([claimedPatch, donePatch, failedPatch, waitingPatch]
    .map(patch => String(patch[fields.status] ?? '').toLowerCase()));

  // A status the queue writes itself is no request of the owner.
  function ownerAsksToRun(status) {
    return asksToRun(status) && !ownStatuses.has(status.toLowerCase());
  }

  let { inputFields, statusEvents, applyOwnerStatus, applyAcceptance, applyTaskEvents, revisionVerified } = createTaskEvents({
    dispatcher, fields, options, coalesceMs, owner, journal,
    assignedHere, acknowledge, release, now,
    asksToRun: ownerAsksToRun,
  });

  let archivedTasks = createArchivedTasks({
    dispatcher, fields, statusEvents, journal, complete, applyOwnerStatus, alert,
    patches: {
      done: donePatch,
      failed: failedPatch,
    },
  });

  function artifactColumnOf(settings) {
    if (!settings?.column || !dispatcher.artifactLookup) return null;
    if ([...writtenFields, ...inputFields, fields.assignee, fields.status, identity.number].includes(settings.column)) {
      alert('artifacts_column_taken', `The "${settings.column}" column has another use in this queue, so no artifacts are written.`);
      return null;
    }
    return createArtifactColumn({
      settings, source, fields, identity, journal, alert, reportDisplaced,
      lookup: () => dispatcher.artifactLookup(),
      assignedHere,
      held: startsHeld,
    });
  }
  let artifactColumn = artifactColumnOf(options.artifacts);

  let writeClaim = createClaimWriter({
    source, fields, guardFields, owner, leaseTtlMs, settleMs, maxWriteLagMs, now, sleep, readTasks, journal, checked,
  });

  let conditional = Boolean(source.compareAndSet);
  let { journalIntent, confirmIntent, withdrawUnproven, restoreIntent, yieldToClaimHolder } = createClaimIntents({
    journal, dispatcher, writeRow, readTasks, fields, owner, conditional, alert, leaseTtlMs, settleMs, now, sleep,
  });

  async function dispatch(entry, task, result) {
    if (startsHeld()) {
      skip(result, task, 'paused');
      return;
    }
    let sessionId;
    try {
      ({ sessionId } = await dispatcher.start({
        ...task,
        claimedStatus: entry.claimedStatus ?? task.status,
        revision: entry.revision ?? 1,
        fingerprint: entry.fingerprint ?? null,
        ...('ownerStage' in entry ? { ownerStage: entry.ownerStage } : {}),
        cardId: entry.sessionId ?? null,
        asksToRun: ownerAsksToRun(entry.claimedStatus ?? task.status),
      }));
    } catch (error) {
      if (error.code === 'generation_fenced') throw error;
      if (error.code === 'TRACKER_GROUP_REQUIRED') {
        await release(entry, task, 'released', error.message, true);
        skip(result, task, 'group_unavailable');
        return;
      }
      await finish(entry, task, 'failed', `dispatch_failed: ${error.message}`, result);
      return;
    }
    let running = {
      ...entry,
      rowKey: task.rowKey,
      state: 'running',
      sessionId,
      updatedAt: now(),
    };
    delete running.startGuard;
    if (fields.session && task.sessionId !== sessionId) {
      try {
        await writeRow(task, { [fields.session]: sessionId }, { repeat: true });
      } catch (error) {
        if (!RETRY_CODES.has(error.code)) throw error;
        journal.put(running);
        skip(result, task, error.code);
        return;
      }
    }
    journal.put(running);
    result.claimed.push({ taskId: entry.taskId, rowKey: task.rowKey, sessionId });
  }

  async function reconcileActive({ tasks, archive, problem }, result) {
    let notOccupying = new Set();
    let reserved = 0;
    async function reconcile(active, task) {
      if (!task && !archive) {
        // The row may be on the history tab with a status that ends the task.
        alert(problem.reason, problem.message);
        return;
      }
      let archived = archive?.tasks.filter(item => item.taskId === active.taskId) ?? [];
      if (!task && archived.length === 1 && await archivedTasks.close(active, archived[0], result)) return;
      if (archived.length > (task ? 0 : 1)) history.reportRunning(active.taskId);
      if (active.delivery) {
        let unique = tasks.filter(item => item.taskId === active.taskId).length === 1;
        let recovery = unique && task && assignedHere(task)
          ? await recoverDelivery(active, task, result) : 'hold';
        if (recovery === 'done') return;
        if (recovery === 'hold') {
          notOccupying.add(active.taskId);
          if (task) skip(result, task, 'delivery_unconfirmed');
          let message = `Check task ${active.taskId} before retrying its unconfirmed result.`;
          alert('delivery_unconfirmed', message, active.taskId);
          return;
        }
        active = journal.get(active.taskId);
      }
      if (task?.claim && (task.claim.token !== active.token || task.claim.owner !== owner)) {
        alert('claim_conflict', `Task ${active.taskId} has a different claim.`, active.taskId);
        await yieldToClaimHolder(active, task);
        return;
      }
      if (active.state === 'claimed') {
        if (!task) {
          alert('row_missing', `Restore the row for task ${active.taskId} before dispatch.`, active.taskId);
          notOccupying.add(active.taskId);
          return;
        }
        let changed = active.fingerprint
          && inputSnapshot(task.fields, inputFields).fingerprint !== active.fingerprint;
        let retryStart = task.status !== active.lastStatus && takenHere(task)
          && task.status === active.claimedStatus && active.startGuard
          && active.startGuard === rowReceipt(task, fields, guardFields);
        if (!task.claim || !assignedHere(task) || changed
            || (task.status !== active.lastStatus && !retryStart)) {
          await release(active, task, 'released', 'Task changed before dispatch');
          return;
        }
        if (startsHeld()) {
          skip(result, task, 'paused');
          return;
        }
        if (retryStart) await writeRow(task, claimStartPatch(task, active.shown));
        await dispatch(active, task, result);
        return;
      }
      if (task && !task.claim && assignedHere(task)) {
        let sameSession = !fields.session || task.sessionId === active.sessionId;
        if (sameSession && !task.fields[fields.claim] && task.status === active.lastStatus) {
          await renewClaim(active, task);
        } else {
          skip(result, task, 'claim_conflict');
          alert('claim_conflict', `Task ${active.taskId} no longer holds this claim.`, active.taskId);
        }
        return;
      }
      let entry = await applyTaskEvents(active, task, result);
      if (entry.state !== 'running') return;
      // A task the owner paused keeps its claim and the pause acknowledgement until it resumes.
      if (entry.paused) {
        let shown = await reportPause(entry, task);
        if (await renewClaim(shown, task) === 'conflict') await yieldToClaimHolder(shown, task);
        else notOccupying.add(entry.taskId);
        return;
      }
      let report = runReport(await dispatcher.status(entry.sessionId ?? '', task, {
        settling: Boolean(entry.pending),
        asked: isDecision(entry),
      }));
      if (['done', 'failed'].includes(report.state) && !revisionVerified(entry, task, report)) {
        let reason = entry.pending ? 'edit pending' : `current revision ${entry.revision ?? 1}`;
        let detail = `Task ${entry.taskId} held revision ${report.revision ?? '?'} (${reason}).`;
        alert('stale_result', detail, entry.taskId);
        report = { state: 'running' };
      }
      if (report.state === 'running' || report.state === 'waiting') {
        let progressed = await reportProgress(entry, task, report);
        if (await renewClaim(progressed, task) === 'conflict') await yieldToClaimHolder(progressed, task);
        else if (report.state === 'waiting') notOccupying.add(entry.taskId);
        return;
      }
      let reason = report.state === 'unknown' ? 'session_missing' : undefined;
      if (reason) reserved++;
      await finish(entry, task, report.state === 'done' ? 'done' : 'failed', reason, result, report);
    }
    for (let active of journal.active()) {
      let task = claimedRow(tasks, active) ?? findTask(tasks, active.taskId, active.rowKey);
      if (journal.openWrite(active.taskId)) {
        if (task) skip(result, task, 'write_unconfirmed');
        continue;
      }
      try {
        await reconcile(active, task);
      } catch (error) {
        if (!RETRY_CODES.has(error.code) || !task) throw error;
        skip(result, task, error.code);
      }
    }
    return { notOccupying, reserved };
  }

  function skip(result, task, reason) {
    result.skipped.push({ taskId: task.taskId, rowKey: task.rowKey, reason });
  }

  async function claimNew({ tasks, archive, problem }, result, { notOccupying, reserved }) {
    let running = journal.active().filter(entry => !notOccupying.has(entry.taskId)).length + reserved;
    let limit = concurrency;
    await withdrawUnproven(tasks);
    for (let task of canonicalTasks({ tasks, assignedHere, journal, skipStatuses, result })) {
      noteStatusLeft(task, journal.get(task.taskId));
      let archived = archive?.holderOf(task);
      if (archived) {
        result.skipped.push({
          taskId: task.taskId,
          rowKey: task.rowKey,
          reason: 'duplicate',
          duplicateOf: `history:${archived.rowKey}`,
        });
        let runs = journal.active().some(entry => entry.taskId === task.taskId);
        if (takenHere(task) && !runs) history.reportConflict(task, archived);
        continue;
      }
      if (!takenHere(task)) continue;
      // A task released by a reassignment is claimed afresh when it comes back (a new ownership check).
      let entry = journal.get(task.taskId);
      if (entry?.state === 'released' && entry.waitingForGroup && task.status === entry.waitingForGroup) continue;
      let intent = entry?.state === 'claiming' ? entry : null;
      if (intent) entry = intent.previous?.entry ?? undefined;
      if (isFinished(entry)) {
        if (!intent && !reopens(task, entry)) {
          skip(result, task, `already_${entry.state}`);
          continue;
        }
      } else if (entry && entry.state !== 'released') continue;
      if (journal.openWrite(task.taskId)) {
        skip(result, task, 'write_unconfirmed');
        continue;
      }
      // A claim intent from before a restart: the row may already hold this installation's claim.
      let adopted = intent ? await adoptClaimIntent({ intent, readTasks, owner, conditional, settleMs, now, sleep }) : null;
      if (intent && !adopted && !conditional && !intent.writtenAt) {
        skip(result, task, 'claim_uncertain');
        continue;
      }
      if (intent && !adopted) restoreIntent(intent);
      if (claimsHeld() && !adopted) {
        skip(result, task, 'paused');
        continue;
      }
      if (problem && !adopted) {
        skip(result, task, problem.reason);
        alert(problem.reason, problem.message);
        continue;
      }
      if (!task.title) {
        skip(result, task, 'no_title');
        continue;
      }
      if (claimIsLive(task) && !adopted) {
        skip(result, task, 'claimed');
        continue;
      }
      let fresh = adopted;
      let pending = intent;
      if (!adopted) {
        // A newly dispatched row may not have reserved an agent slot yet. Bound this poll by the
        // initial headroom and tighten it before each claim if the host got busier or the budget fell.
        if (running < limit) {
          let budget = readBudget();
          limit = Math.min(limit, budget.limit, running + budget.available);
        }
        if (running >= limit) {
          skip(result, task, 'at_capacity');
          continue;
        }
        let { observedAt, tasks: freshTasks } = await readTasks();
        fresh = findTask(freshTasks, task.taskId, task.rowKey);
        if (!fresh || !mayStart(fresh, entry)) continue;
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
        if (claimsHeld()) {
          skip(result, fresh, 'paused');
          continue;
        }
        // The claim intent is journaled before the write: a restart in the settle window finds its own claim.
        pending = journalIntent(fresh, entry);
        let written = await writeClaim(fresh, observedAt, pending.token, () => confirmIntent(pending));
        if (written.outcome !== 'won') {
          restoreIntent(pending);
          skip(result, fresh, `claim_${written.outcome}`);
          if (written.outcome === 'uncertain') {
            alert('claim_uncertain', `Claim write for task ${fresh.taskId} was too slow to trust; withdrawn.`, fresh.taskId);
          }
          continue;
        }
        fresh = written.task;
      }
      if (!mayStart(fresh, entry) || !fresh.title) {
        await writeRow(fresh, { [fields.claim]: '' }, { repeat: true });
        restoreIntent(pending);
        skip(result, fresh, 'row_changed');
        continue;
      }
      let claim = fresh.claim;
      // The claim takes the task at the input revision the row states now.
      let snapshot = inputSnapshot(fresh.fields, inputFields);
      let { question, continued, sessionId, revision } = continuationOf(fresh, entry, snapshot.fingerprint);
      let shown = claimedShown(continued);
      let startPatch = claimStartPatch(fresh, shown);
      /** @type {JournalEntry} */
      let claimed = withWrittenStatus({
        ...ownerStageOf({
          task: fresh,
          field: fields.stage,
          entry,
          started: continued,
          foreignClaim: Boolean(task.claim && ![claim.token, entry?.token].includes(task.claim.token)),
        }),
        ...(entry ? { handled: entry.handled, statusEvents: entry.statusEvents, answeredKey: entry.answeredKey } : {}),
        ...(entry?.state === 'released' && entry.fingerprint === snapshot.fingerprint
          ? { answerText: entry.answerText, answerBeside: entry.answerBeside } : {}),
        // The row still shows the note of the earlier claim: the first report replaces it.
        ...(entry ? { reported: 'reclaimed' } : {}),
        ...(sessionId ? { sessionId } : {}),
        taskId: fresh.taskId,
        rowKey: fresh.rowKey,
        token: claim.token,
        state: 'claimed',
        shown,
        claimedStatus: fresh.status,
        startGuard: rowReceipt(fresh, fields, guardFields),
        lastStatus: fresh.status,
        revision,
        fingerprint: snapshot.fingerprint,
        inputValues: snapshot.values,
        inputFields: [...inputFields].sort(),
        fingerprintVersion: FINGERPRINT_VERSION,
        expiresAt: claim.expiresAt,
        updatedAt: now(),
      }, question ? {} : startPatch);
      if (question) {
        try {
          await release({ ...claimed, shown: {}, askedForCard: true }, fresh, 'released', question, true);
        } catch (error) {
          if (!RETRY_CODES.has(error.code)) throw error;
          skip(result, fresh, error.code);
          continue;
        }
        skip(result, fresh, 'card_unrecognised');
        alert('task_needs_decision', `Task ${fresh.taskId} needs a decision: ${question}`, fresh.taskId);
        continue;
      }
      journal.put(claimed);
      if (startsHeld()) {
        skip(result, fresh, 'paused');
        continue;
      }
      if (Object.keys(startPatch).length) {
        try {
          await writeRow(fresh, startPatch);
        } catch (error) {
          if (!RETRY_CODES.has(error.code)) throw error;
          // An unconfirmed start is dispatched by the next poll, once the row shows it.
          if (error.code === 'row_changed') journal.put(pending);
          skip(result, fresh, error.code);
          continue;
        }
      }
      try {
        await dispatch(claimed, fresh, result);
      } catch (error) {
        if (!RETRY_CODES.has(error.code)) throw error;
        skip(result, fresh, error.code);
      }
      if (journal.get(fresh.taskId)?.state === 'running') running += 1;
    }
  }

  let lockStaleMs = Math.max(30 * 60_000, settleMs * 10);
  let rowAccess = {
    fields, inputFields, journal, lockPath, lockStaleMs, readTasks, writeRow, owner, assignedHere,
  };
  let amendInput = createAmendment({
    ...rowAccess,
    cardFields: options.cardFields,
  });

  let redeliver = createRedeliver({
    ...rowAccess, finishedPatch, snapshotPatch, donePatch, notifications, now, dispatcher,
  });

  return {
    owner,
    // An owner's scope amendment through the task's row (tracker-amendment.js).
    amendInput,
    // The board's delivery correction of a finished-as-failed task (see redeliver.js).
    redeliver,
    /**
     * One pass: reconcile the tasks this installation runs (renew claims, write results back), then claim
     * new tasks up to the available host budget and optional concurrency ceiling.
     * @returns {Promise<import('./tracker-reports.js').PollResult>}
     */
    async poll() {
      if (fence && !fence.isCurrent()) return emptyResult(true);
      let release = tryFileLock(lockPath, {
        staleMs: lockStaleMs,
      });
      if (!release) return emptyResult(true);
      try {
        journal.reload();
        let result = emptyResult();
        let listing = await history.read();
        if (await checked.settleAll(listing.tasks, listing.archive?.tasks ?? null)) listing = await history.read();
        artifactColumn?.settle(listing);
        let { tasks, archive } = listing;
        try {
          rowCheck.check(listing);
        } catch (error) {
          console.error(`[tracker-queue] the row check was skipped this poll: ${error.message}`);
        }
        // The owner may accept a result and move its row to the history before this poll sees the status.
        let listed = [...tasks, ...(archive?.tasks ?? [])];
        for (let task of listed) {
          let unique = listed.filter(item => item.taskId === task.taskId).length === 1;
          if (unique) await applyAcceptance(journal.get(task.taskId), task, result);
        }
        let capacity = await reconcileActive(listing, result);
        await claimNew(listing, result, capacity);
        await artifactColumn?.sync(listing);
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
