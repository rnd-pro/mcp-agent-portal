import path from 'node:path';

import { tryFileLock } from '../ops/file-lock.js';
import { hostAgentBudget } from '../../../packages/agent-pool-mcp/src/runner/host-admission.js';
import { createQueueJournal, sourceKeyOf } from './queue-journal.js';
import { reportDisplacedWrite } from './displaced-writes.js';
import { createAutomaticDone } from './automatic-done.js';
import { awaitsOwnerReview } from './review-stage.js';
import { createClaimWriter, ownerFields } from './tracker-claim.js';
import { createArchiveRules } from './archive-rules.js';
import { createArchivedTasks } from './archived-tasks.js';
import { outcomeOf } from './acceptance-patch.js';
import { ENDED } from './row-end.js';
import { createAcceptanceDisplay } from './tracker-acceptance.js';
import { createLateInputHint } from './late-input.js';
import { createArtifactColumn } from './artifact-column.js';
import { createCheckedWrites } from './tracker-checked-writes.js';
import { createTrackerHistory } from './tracker-history.js';
import { createRowCheck } from './row-collisions.js';
import { createRowWriter } from './tracker-row-writes.js';
import { createContinuation, startStatusOf } from './continuation.js';
import { createNewClaims } from './new-claims.js';
import { inputSnapshot } from './input-revision.js';
import { createRowArchive } from './row-archive.js';
import { createHandoff } from './handoff.js';
import { createRunningTasks } from './running-tasks.js';
import { createRedeliver } from './redeliver.js';
import { createTrackerAlert } from './tracker-alert.js';
import { createTaskEvents } from './tracker-task-events.js';
import { emptyResult } from './tracker-reports.js';
import { createAmendment } from './tracker-amendment.js';
import {
  DEFAULT_SKIP_STATUSES,
  PAUSED_STATUS,
  createClaimIntents,
  fencedDispatcher,
  fencedSource,
} from './tracker-continuity.js';
import {
  DEFAULT_FIELDS,
  DEFAULT_NOTIFICATIONS,
  TASK_NUMBER_COLUMN,
  formatTrackerDate,
  taskFromRow,
  writtenFieldNames,
} from './tracker-rows.js';

/** @typedef {import('./task-sources.js').TrackerTaskSource} TrackerTaskSource */
/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */
/** @typedef {import('./tracker-rows.js').TrackerFieldMap} TrackerFieldMap */
/** @typedef {import('./tracker-reports.js').TrackerRunState} TrackerRunState */
/** @typedef {import('./tracker-reports.js').TrackerRunReport} TrackerRunReport */

/**
 * Runs claimed tasks. `start` must be idempotent per task id: after a crash the queue calls it again. The
 * optional `applyEvent` (a logical event of a running task, idempotent per event key) and `delivered` (the
 * result is on the row) let a dispatcher follow the task; without them it sees only ready tasks and results.
 * `locate` finds the card that already holds a task; `problem` says why no single card can be named. A task that
 * continues starts with the `cardId` to continue and a higher `revision` when its card must take the row again;
 * `asksToRun` says the owner set a start status. `rests` says that nothing runs or is open on a card and below it.
 * `handoff` says whether a reassigned task can be released; without it the release follows the reassignment at once.
 * @typedef {object} TrackerDispatcher
 * @property {(task: TrackerTask & {revision?: number, fingerprint?: string, cardId?: string|null, asksToRun?: boolean}) => Promise<{ sessionId: string }>} start
 * @property {(task: TrackerTask, sessionId?: string) => {card: import('./continuation.js').HeldCard|null, problem: string|null}} [locate]
 * @property {(sessionId: string) => boolean} [rests]
 * @property {(sessionId: string) => Promise<import('../orchestration/task-handoff.js').HandoffState>} [handoff]
 * @property {(cardId: string) => boolean} [retryPush] one more try for a push of recorded commits that was given up
 * @property {(sessionId: string, task?: TrackerTask, state?: {settling: boolean, asked: boolean, turnWaitedMs: number}) => Promise<TrackerRunState | TrackerRunReport>} status
 * @property {(sessionId: string, task: TrackerTask) => import('../orchestration/owner-acceptance.js').AcceptanceGap|null} [acceptanceGap] why a finished result waits for the
 *   owner, without any effect on the card; null when the row and the board need no separate acceptance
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
 *   restoreArchived: ReturnType<typeof createRowArchive>['restore'],
 *   archiveStatus: ReturnType<typeof createRowArchive>['status'], forget: (taskId: string) => void }}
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
    ...[donePatch[fields.status]].filter(Boolean).map(status => status.toLowerCase()),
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
  let sourceKey = sourceKeyOf(source.id);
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
    rowStates: { donePatch, claimedPatch, statusEvents: options.statusEvents, notifications },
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

  function takenHere(task) {
    let status = task.status.toLowerCase();
    if (skipStatuses.has(status)) return false;
    return !eligibleStatuses || eligibleStatuses.has(status);
  }

  let endAwaitsReview = awaitsOwnerReview(donePatch[fields.status], options.statusEvents);
  let {
    writeRow, withWrittenStatus, claimCell, finish, reportProgress, reportPause, claimedShown, claimStartPatch,
    renewClaim, acknowledge, release, snapshotPatch, finishedPatch, recoverDelivery, complete,
  } = createRowWriter({
    writeChecked: checked.write,
    source, fields, guardFields, owner, journal, notifications, dateFormat, leaseTtlMs, alert, now, endAwaitsReview,
    statusEvents: options.statusEvents,
    asksToRun: status => asksToRun(status),
    ownerAsksToRun,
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

  let { inputFields, statusEvents, applyOwnerStatus, applyAcceptance, closeHandedOver, applyTaskEvents, revisionVerified } = createTaskEvents({
    dispatcher, fields, options, coalesceMs, owner, journal,
    assignedHere, acknowledge, release, alert, now,
    asksToRun: ownerAsksToRun,
  });

  let acceptanceDisplay = createAcceptanceDisplay({
    fields, statusEvents, notifications, owner, journal, writeRow, snapshotPatch, assignedHere, now,
  });

  let automaticDone = createAutomaticDone({
    fields, donePatch, notifications, owner, journal, dispatcher, writeRow, withWrittenStatus, snapshotPatch,
    claimedPatch, claimCell, leaseTtlMs, revisionVerified, assignedHere, alert, now,
  });

  let lateInput = createLateInputHint({
    fields, inputFields, statusEvents, asksToRun, source, journal, writeRow, assignedHere,
    priorityField: options.cardFields?.priority,
    startStatus: startStatusOf(options.eligibleStatuses),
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

  let { dispatch, reconcileActive } = createRunningTasks({
    dispatcher, fields, guardFields, inputFields, owner, journal, history, archivedTasks, alert, now, startsHeld,
    assignedHere, takenHere, applyTaskEvents, revisionVerified, yieldToClaimHolder,
    writeRow, claimStartPatch, release, finish, recoverDelivery, renewClaim, reportPause, reportProgress,
    asksToRun: ownerAsksToRun,
    advanceHandoff: createHandoff({
      dispatcher, fields, owner, journal, reportProgress, renewClaim, release, alert, now,
    }),
  });
  let claimNew = createNewClaims({
    source, fields, writtenFields, guardFields, inputFields, owner, journal, history, alert, now, sleep, settleMs,
    concurrency, readBudget, claimsHeld, startsHeld, skipStatuses, readTasks, writeClaim, dispatch, conditional,
    assignedHere, takenHere, reopens, noteStatusLeft, continuationOf, journalIntent, confirmIntent, withdrawUnproven, restoreIntent,
    writeRow, withWrittenStatus, claimedShown, claimStartPatch, release,
  });

  let lockStaleMs = Math.max(30 * 60_000, settleMs * 10);
  let rowAccess = {
    fields, inputFields, journal, lockPath, lockStaleMs, readTasks, writeRow, owner, assignedHere,
  };
  let amendInput = createAmendment({
    ...rowAccess,
    cardFields: options.cardFields,
  });

  let redeliver = createRedeliver({
    ...rowAccess, finishedPatch, snapshotPatch, donePatch, notifications, now, dispatcher, endAwaitsReview,
  });

  let rowArchive = createRowArchive({
    source, installationId, identity, fields, alert, fence, now,
    held: claimsHeld,
    writeOpen: () => Boolean(journal.openWrites().length || journal.artifactWrite()),
    ownColumn: options.artifacts?.column,
    stateFile: path.join(stateDir, `${sourceKey}-archive.json`),
    finishedRows: createArchiveRules({
      fields, notifications, dispatcher, journal,
      numberField: identity.number,
      questionFields: options.contextFields ?? [],
      inputFingerprint: task => inputSnapshot(task.fields, inputFields).fingerprint,
      statusEvents,
      assignedHere,
    }),
  });
  // For the removal of old conversations (row-end.js), which reads no sheet.
  function noteRowEnd(task) {
    let entry = journal.get(task.taskId);
    if (!ENDED.has(entry?.state)) return;
    let rowOver = outcomeOf(task.status, statusEvents) !== null;
    if (entry.rowOver !== rowOver) journal.put({
      ...entry,
      rowOver,
    });
  }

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
        let shown = [];
        for (let task of listed) {
          let unique = listed.filter(item => item.taskId === task.taskId).length === 1;
          if (!unique) continue;
          noteRowEnd(task);
          if (await automaticDone.settle(task, !tasks.includes(task)) === 'retry') continue;
          try {
            await applyAcceptance(journal.get(task.taskId), task, result);
            await closeHandedOver(journal.get(task.taskId), task, result);
          } catch (error) {
            if (error.code !== 'event_failed') throw error;
          }
          if (!tasks.includes(task)) continue;
          await acceptanceDisplay.show(task);
          shown.push(task);
        }
        let capacity = await reconcileActive(listing, result);
        await claimNew(listing, result, capacity);
        await lateInput.show(shown);
        await artifactColumn?.sync(listing);
        await rowArchive.run(listing);
        return result;
      } finally {
        release();
      }
    },
    archiveStatus: rowArchive.status,
    /**
     * Brings an archived row back to the task tab (row-archive.js).
     * @param {string} name its task ID, or the name an alert gave it
     */
    async restoreArchived(name) {
      let release = tryFileLock(lockPath, {
        staleMs: lockStaleMs,
      });
      if (!release) return { ok: false, reason: 'busy' };
      try {
        journal.reload();
        return await rowArchive.restore(name);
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
