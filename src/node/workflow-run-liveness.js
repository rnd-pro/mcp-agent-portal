import { runCeilingSeconds } from '../../packages/agent-pool-mcp/src/runner/config.js';
import { isProcessAlive } from './ops/process.js';

export const WORKER_ALIVE = 'alive';
export const WORKER_EXITED = 'exited';
export const WORKER_UNKNOWN = 'unknown';

export const RUN_LOST_REASON_EXITED = 'exited';
export const RUN_LOST_REASON_QUIET = 'quiet';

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
function lookupTask(runtimeTasks, taskId) {
  if (runtimeTasks instanceof Map) return runtimeTasks.get(taskId);
  return runtimeTasks?.[taskId];
}
