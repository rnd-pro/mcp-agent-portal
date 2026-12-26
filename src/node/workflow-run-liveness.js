import { runCeilingSeconds } from '../../packages/agent-pool-mcp/src/runner/config.js';
import { isProcessAlive } from './ops/process.js';

export const RUNNING_RUN_STATUSES = new Set(['requested', 'running', 'recovering']);

export const WORKER_ALIVE = 'alive';
export const WORKER_EXITED = 'exited';
export const WORKER_UNKNOWN = 'unknown';

export const RUN_LOST_REASON_EXITED = 'exited';
export const RUN_LOST_REASON_QUIET = 'quiet';

export const LIVE_WORKER_WAIT_REASON = 'waiting_live_worker';
const LATE_RESULT_GRACE_MS = 60_000;

const STALE_AUDIT_REFUSAL_PATTERN = /artifacts changed after the audit/i;

/**
 * Worker process ids of one agent-pool task: the task's own pid and its tracked children.
 * @param {object} [task]
 * @param {unknown} [task.pid]
 * @param {Array<{pid?: unknown}>} [task.trackedChildren]
 * @returns {number[]}
 */
export function taskWorkerPids(task = {}) {
  let children = Array.isArray(task.trackedChildren) ? task.trackedChildren : [];
  let pids = [
    task.pid,
    ...children.map(child => child?.pid),
  ];
  return [...new Set(pids.filter(pid => Number.isInteger(pid) && pid > 0))];
}

/**
 * Last activity of an agent-pool task: the newest of its update, last event and completion stamps. Agent Pool stops
 * moving updatedAt while a worker still streams, so lastEventAt keeps the task fresh.
 * @param {object} [task]
 * @returns {number|null}
 */
export function taskActivityTimestamp(task = {}) {
  let stamps = [
    task.updatedAt,
    task.lastEventAt,
    task.completedAt,
  ]
    .filter(value => value !== null && value !== undefined)
    .map(Number)
    .filter(Number.isFinite);
  if (stamps.length > 0) return Math.max(...stamps);
  return task.startedAt ?? null;
}

/**
 * Liveness of one agent-pool task's worker. `unknown` when the task reports no pid, so the caller falls back to
 * the time-based limit.
 * @param {object} [task]
 * @param {(pid: number) => boolean} [isAlive]
 * @returns {'alive'|'exited'|'unknown'}
 */
export function taskWorkerState(task = {}, isAlive = isProcessAlive) {
  let pids = taskWorkerPids(task);
  if (!pids.length) return WORKER_UNKNOWN;
  return pids.some(pid => isAlive(pid)) ? WORKER_ALIVE : WORKER_EXITED;
}

/**
 * Liveness of a run across all of its runtime tasks: alive when any worker runs, exited when every reporting worker
 * has exited, unknown when no task reports a pid.
 * @param {{taskIds?: string[]}} run
 * @param {Map<string, object>|object} runtimeTasks
 * @param {(pid: number) => boolean} [isAlive]
 * @returns {'alive'|'exited'|'unknown'}
 */
export function runWorkerState(run, runtimeTasks, isAlive = isProcessAlive) {
  let states = [...new Set(run?.taskIds ?? [])]
    .map(taskId => taskWorkerState(lookupTask(runtimeTasks, taskId), isAlive));
  if (states.includes(WORKER_ALIVE)) return WORKER_ALIVE;
  if (states.includes(WORKER_EXITED)) return WORKER_EXITED;
  return WORKER_UNKNOWN;
}

/**
 * Does the card have an executor whose worker process still runs in any of its runs?
 * @param {Array<{taskIds?: string[]}>} runs
 * @param {Map<string, object>|object} runtimeTasks
 * @param {(pid: number) => boolean} [isAlive]
 * @returns {boolean}
 */
export function hasLiveWorker(runs, runtimeTasks, isAlive = isProcessAlive) {
  return runs.some(run => runWorkerState(run, runtimeTasks, isAlive) === WORKER_ALIVE);
}

/**
 * The named wait of a run whose task hit the delegate soft timeout while its worker process still runs. Agent Pool
 * keeps such a task running or, in some results, settles it as done; either way the run stays in flight until the late
 * result arrives or the process exits.
 * @param {{taskIds?: string[]}} run
 * @param {Map<string, object>|object} runtimeTasks
 * @param {(pid: number) => boolean} [isAlive]
 * @returns {{reason: string, pid: number, taskId: string, since: number|null}|null}
 */
export function softTimeoutLiveWait(run, runtimeTasks, isAlive = isProcessAlive) {
  for (let taskId of new Set(run?.taskIds ?? [])) {
    let task = lookupTask(runtimeTasks, taskId);
    if (task?.softTimeout !== true || taskWorkerState(task, isAlive) !== WORKER_ALIVE) continue;
    return {
      reason: LIVE_WORKER_WAIT_REASON,
      pid: taskWorkerPids(task).find(pid => isAlive(pid)),
      taskId,
      since: task.completedAt ?? null,
    };
  }
  return null;
}

/**
 * Whether a task of the run ended only by its soft timeout: its final result has not arrived.
 * @param {{taskIds?: string[]}} run
 * @param {Map<string, object>|object} runtimeTasks
 * @returns {boolean}
 */
export function hasProvisionalEnd(run, runtimeTasks) {
  return (run?.taskIds ?? []).some(taskId => lookupTask(runtimeTasks, taskId)?.softTimeout === true);
}

/**
 * The live-worker wait, and after the worker exited the short wait for the late result, which Agent Pool reports only
 * once the output of the process is read.
 * @param {{taskIds?: string[], liveWorkerWait?: {exitedAt?: number}|null}} run
 * @param {Map<string, object>|object} runtimeTasks
 * @param {number} now epoch milliseconds
 * @returns {object|null}
 */
export function lateResultWait(run, runtimeTasks, now) {
  let live = softTimeoutLiveWait(run, runtimeTasks);
  if (live || !hasProvisionalEnd(run, runtimeTasks) || runWorkerState(run, runtimeTasks) !== WORKER_EXITED) return live;
  let exitedAt = run.liveWorkerWait?.exitedAt ?? now;
  return now - exitedAt < LATE_RESULT_GRACE_MS ? { reason: LIVE_WORKER_WAIT_REASON, exitedAt } : null;
}

/**
 * How long a live worker may stay silent before it counts as quiet: the run's own route ceiling (its hard limit times
 * the hard timeout multiplier) plus the freshness window. Null when the route records no hard limit, so a live worker
 * is then ended only by Agent Pool's own hard limit.
 * @param {{routing?: {limits?: {hardSeconds?: number}}}} run
 * @param {number} freshnessMs
 * @returns {number|null}
 */
export function liveWorkerCeilingMs(run, freshnessMs) {
  let hardSeconds = Number(run?.routing?.limits?.hardSeconds);
  if (!(hardSeconds > 0)) return null;
  return runCeilingSeconds(hardSeconds) * 1000 + freshnessMs;
}

/**
 * What the record of a task that should be waiting or running proves: `alive` for a process that still runs or for
 * activity within the limit, `unverified` for recent activity of a process nobody could identify, else `quiet`.
 * @param {object} task
 * @param {number} currentNow
 * @param {number} limitMs
 * @param {(pid: number) => boolean} [isAlive]
 * @returns {'alive'|'unverified'|'quiet'}
 */
export function taskRecordProof(task, currentNow, limitMs, isAlive = isProcessAlive) {
  let outcome = task.continuity?.outcome;
  if (outcome === 'process_alive' || taskWorkerState(task, isAlive) === WORKER_ALIVE) return 'alive';
  if (currentNow - Number(taskActivityTimestamp(task) ?? 0) > limitMs) return 'quiet';
  return outcome === 'process_unverified' ? 'unverified' : 'alive';
}

/**
 * An escalation whose only blocker is a commit approval that predates the current artifacts: a re-audit fixes it.
 * @param {string|null|undefined} detail
 * @returns {boolean}
 */
export function isStaleAuditRefusal(detail) {
  return STALE_AUDIT_REFUSAL_PATTERN.test(String(detail ?? ''));
}

/**
 * The runtime task of a run's task id, read from a map or a plain object.
 * @param {Map<string, object>|object} runtimeTasks
 * @param {string} taskId
 * @returns {object|undefined}
 */
export function lookupTask(runtimeTasks, taskId) {
  if (runtimeTasks instanceof Map) return runtimeTasks.get(taskId);
  return runtimeTasks?.[taskId];
}
