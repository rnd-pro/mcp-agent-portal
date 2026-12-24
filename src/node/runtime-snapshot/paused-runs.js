// Paused workflow runs as the snapshot shows them: the state of each run and the times of its end, each taken from an
// observed record. A time that was not observed stays unknown with its reason. Nothing is estimated from a completion
// time, a sample time or a reachedAt fallback.
import { rootState } from './attribution.js';
import { reading } from './snapshot.js';

const NO_RECORD = 'no result record (not written or expired)';
const OLD_RECORD = 'not recorded by this Agent Pool version or not observed';
const LEDGER_UNREADABLE = 'Agent Pool ledger not readable';

/**
 * @typedef {object} PausedRunInput
 * @property {string} runId
 * @property {string|null} cardId
 * @property {string|null} projectId
 * @property {string|null} agent agent of the run's task, when known
 * @property {string[]} taskIds tasks the suspension names, in the order the run lists them
 * @property {{leaseExpiresAt?: number, runId?: string|null}|null} lease the card lease, if any
 */

/**
 * Tasks of the run, latest first. The task that is running or has a record wins over the rest.
 * @param {PausedRunInput} run
 * @param {(taskId: string) => object|null} readResult
 * @param {(taskId: string) => object|null} liveSlot
 * @returns {string|null}
 */
function pickTask(run, readResult, liveSlot) {
  let latestFirst = [...run.taskIds].reverse();
  return latestFirst.find(taskId => liveSlot(taskId))
    ?? latestFirst.find(taskId => readResult(taskId))
    ?? latestFirst[0]
    ?? null;
}

/**
 * Why each end time of the run is unknown. A record that lacks a time came from an Agent Pool version that did not
 * record it, or the event was not observed; a live process has no end time yet.
 * @param {{ledgerUnknown: boolean, live: boolean, record: object|null, suspended: boolean}} facts
 * @returns {{checkpoint: string, exit: string, release: string}}
 */
function missingReasons({ ledgerUnknown, live, record, suspended }) {
  if (ledgerUnknown) return { checkpoint: LEDGER_UNREADABLE, exit: LEDGER_UNREADABLE, release: LEDGER_UNREADABLE };
  if (live) return { checkpoint: 'checkpoint not reached yet', exit: 'process still running', release: 'slot still held' };
  if (!record) return { checkpoint: NO_RECORD, exit: NO_RECORD, release: NO_RECORD };
  return {
    checkpoint: suspended ? OLD_RECORD : 'run ended without a checkpoint',
    exit: OLD_RECORD,
    release: OLD_RECORD,
  };
}

/**
 * @param {number|undefined} value
 * @param {string|null} missing the reason when the time is not known
 * @returns {import('./snapshot.js').Reading}
 */
function timeOf(value, missing) {
  return Number.isFinite(value) ? reading(value, 'epoch ms', value) : reading(null, 'epoch ms', null, missing);
}

/**
 * The state of the run. Awaiting resume once its process ended or its checkpoint was recorded; pausing while its
 * process is alive without a checkpoint; unknown when the ledger, the process table or the task is not available.
 * @param {{ledgerUnknown: boolean, taskId: string|null, slot: object|null, processState: string|null, record: object|null}} facts
 * @returns {string}
 */
function stateOf({ ledgerUnknown, taskId, slot, processState, record }) {
  if (ledgerUnknown) return 'unknown';
  if (processState === 'alive') return 'pausing, checkpoint not reached yet';
  if (slot && processState === 'unknown') return 'unknown';
  if (!taskId) return 'unknown';
  if (record?.result?.suspended) return 'paused, awaiting resume';
  if (record) return 'ended without checkpoint';
  return 'paused, awaiting resume';
}

/**
 * @param {PausedRunInput['lease']} lease
 * @param {string} runId
 * @param {number} now
 * @returns {{state: 'none'|'held'|'expired', runId: string|null, otherRun: boolean, expiresAt: import('./snapshot.js').Reading}}
 */
function leaseOf(lease, runId, now) {
  if (!lease) {
    return { state: 'none', runId: null, otherRun: false, expiresAt: reading(null, 'epoch ms', null, 'no card lease') };
  }
  let expiresAt = Number(lease.leaseExpiresAt);
  let hasExpiry = Number.isFinite(expiresAt) && expiresAt > 0;
  return {
    state: hasExpiry && expiresAt < now ? 'expired' : 'held',
    runId: lease.runId ?? null,
    otherRun: Boolean(lease.runId) && lease.runId !== runId,
    expiresAt: hasExpiry
      ? reading(expiresAt, 'epoch ms', expiresAt)
      : reading(null, 'epoch ms', null, 'lease has no expiry recorded'),
  };
}

/**
 * One paused run. `slots.running` holds the running slots of the ledger with their identities; `table` is the process
 * table or null when it was not read; `readResult` returns the stored result record of a task or null.
 * @param {PausedRunInput} run
 * @param {object} context
 * @param {number} context.now
 * @param {{running: Array<{taskId: string|null, agent: string|null, identity: object|null}>, reason: string|null}} context.slots
 * @param {{rows: Map<number, {startedAt: number}>}|null} context.table
 * @param {(taskId: string) => object|null} context.readResult
 * @returns {object}
 */
export function pausedRunItem(run, { now, slots, table, readResult }) {
  let ledgerUnknown = Boolean(slots.reason);
  let liveSlotOf = taskId => (ledgerUnknown ? null : slots.running.find(slot => slot.taskId === taskId) ?? null);
  let taskId = pickTask(run, readResult, liveSlotOf);
  let slot = taskId ? liveSlotOf(taskId) : null;
  let processState = slot ? (table ? rootState(slot.identity, table) : 'unknown') : null;
  let live = processState === 'alive';
  let record = taskId && !live ? readResult(taskId) : null;
  let result = record?.result ?? null;
  let reasons = missingReasons({ ledgerUnknown, live, record, suspended: Boolean(result?.suspended) });
  return {
    runId: run.runId,
    cardId: run.cardId,
    projectId: run.projectId,
    agent: slot?.agent ?? run.agent ?? null,
    taskId,
    taskIds: run.taskIds,
    state: stateOf({ ledgerUnknown, taskId, slot, processState, record }),
    checkpointAt: timeOf(result?.suspended?.at, reasons.checkpoint),
    processExitAt: timeOf(result?.exitedAt, reasons.exit),
    slotReleasedAt: timeOf(record?.slotReleasedAt, reasons.release),
    lease: leaseOf(run.lease, run.runId, now),
    agentSlot: ledgerUnknown ? 'unknown' : slot ? 'occupied' : 'free',
  };
}

/**
 * @param {PausedRunInput[]} runs
 * @param {object} context see pausedRunItem
 * @returns {object[]}
 */
export function pausedRunItems(runs, context) {
  return runs.map(run => pausedRunItem(run, context));
}
