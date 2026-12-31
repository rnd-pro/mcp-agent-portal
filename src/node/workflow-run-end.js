import {
  groupAlive as defaultGroupAlive,
  processEnd,
  processExists as defaultProcessExists,
  readProcessTable,
} from '../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { RUNNING_RUN_STATUSES, taskWorkerPids } from './workflow-run-liveness.js';

/**
 * Answers whether the processes of a run that was asked to stop have ended.
 *
 * @module workflow-run-end
 */

/**
 * Every process the run is known to own: the stop request's processes, the run's remembered worker processes and the
 * worker pids its tasks report now. One entry per pid; an entry with a recorded identity wins over a bare pid.
 *
 * @param {{processes?: Array<{pid: number, startedAt?: number|null, name?: string|null}>}|null|undefined} stopRequest
 * @param {Array<object>} tasks runtime task records of the run
 * @param {Array<{pid: number, startedAt?: number|null, name?: string|null}>} [workerProcesses] processes remembered on the run
 * @returns {Array<{pid: number, identity: object|null, exists: boolean}>}
 */
function stopTargets(stopRequest, tasks, workerProcesses = []) {
  let known = [...(stopRequest?.processes ?? []), ...workerProcesses].map(item => ({
    pid: item.pid,
    identity: item.startedAt && item.name
      ? { pid: item.pid, startedAt: item.startedAt, name: item.name }
      : null,
    exists: true,
  }));
  let extra = tasks.flatMap(task => taskWorkerPids(task))
    .map(pid => ({ pid, identity: null, exists: true }));
  let byPid = new Map();
  for (let target of [...known, ...extra]) {
    let held = byPid.get(target.pid);
    if (!held || (!held.identity && target.identity)) byPid.set(target.pid, target);
  }
  return [...byPid.values()];
}

/**
 * Whether the run has a recorded process that is not yet proven ended. A run without one has no end to wait for,
 * and only a person's answer or an explicit stop can settle it.
 *
 * @param {{processes?: Array<object>}|null|undefined} stopRequest
 * @param {Array<object>} tasks runtime task records of the run
 * @param {Array<object>} [workerProcesses] processes remembered on the run
 * @returns {boolean}
 */
export function hasRecordedProcess(stopRequest, tasks, workerProcesses = []) {
  return stopTargets(stopRequest, tasks, workerProcesses).length > 0;
}

/**
 * @param {{pid: number, identity: object|null, exists: boolean}} target
 * @param {{processExists?: (pid: number) => boolean, groupAlive?: (pid: number) => boolean}} deps
 * @returns {'ended'|'alive'|'unknown'}
 */
function targetWithoutIdentity(target, { processExists, groupAlive }) {
  if (processExists(target.pid) || groupAlive(target.pid)) return 'unknown';
  return 'ended';
}

/**
 * A stop request that a person released (its open question was answered while no process was recorded) counts as
 * ended only while no process is recorded. A process that becomes known later is not released by that answer.
 *
 * @param {{processes?: Array<object>, released?: object|null}|null} stopRequest
 * @param {Array<object>} tasks
 * @param {{table?: object, processExists?: Function, groupAlive?: Function, workerProcesses?: Array<object>}} [deps]
 * @returns {'ended'|'alive'|'unknown'}
 */
export function stopRequestEnd(stopRequest, tasks, deps = {}) {
  let processExists = deps.processExists ?? defaultProcessExists;
  let groupAlive = deps.groupAlive ?? defaultGroupAlive;
  let targets = stopTargets(stopRequest, tasks, deps.workerProcesses ?? []);
  if (targets.length === 0) return stopRequest?.released ? 'ended' : 'unknown';
  let table;
  try {
    table = deps.table ?? readProcessTable();
  } catch {
    return 'unknown';
  }
  let states = targets.map(target => (target.identity
    ? processEnd(target, table, groupAlive).state
    : targetWithoutIdentity(target, { processExists, groupAlive })));
  if (states.includes('alive')) return 'alive';
  if (states.includes('unknown')) return 'unknown';
  return 'ended';
}

/**
 * Reads the process table once per reconcile pass. A failed read answers 'unknown' for the rest of the pass.
 *
 * @param {{readTable?: () => object, processExists?: Function, groupAlive?: Function}} [deps]
 * @returns {(stopRequest: object, tasks: Array<object>, workerProcesses?: Array<object>) => 'ended'|'alive'|'unknown'}
 */
export function stopEndReader(deps = {}) {
  let readTable = deps.readTable ?? readProcessTable;
  let table = null;
  let failed = false;
  return (stopRequest, tasks, workerProcesses = []) => {
    if (failed) return 'unknown';
    if (!table) {
      try {
        table = readTable();
      } catch {
        failed = true;
        return 'unknown';
      }
    }
    return stopRequestEnd(stopRequest, tasks, { ...deps, table, workerProcesses });
  };
}

export const LOST_RUN_END_CALL_LIMIT = 3;
export const LOST_RUN_END_INTERVAL_MS = 60_000;
/** How long a stop may stay unproven before a person is asked. */
export const UNCONFIRMED_STOP_PERSON_MS = 15 * 60_000;

/**
 * Whether a run whose stop was requested has no proven end long enough that a person must decide. A lost run is asked
 * after its end calls are used up and one interval has passed; any other stop after its request has stood for 15 minutes.
 * A hold that was already due stays due while it is unconfirmed and not released, so a failed cancel or stop does not
 * withdraw the question.
 * @param {{stopRequest?: object|null}|null|undefined} run
 * @param {number} now
 * @returns {boolean}
 */
export function stopNeedsPerson(run, now) {
  let request = run?.stopRequest;
  if (request?.state !== 'unconfirmed' || request.released) return false;
  if (Number.isFinite(request.personDueAt)) return true;
  if (request.action === 'lost') {
    return request.calls >= LOST_RUN_END_CALL_LIMIT
      && (request.lastCallAt === null || now - Number(request.lastCallAt) >= LOST_RUN_END_INTERVAL_MS);
  }
  return now - Number(request.at) >= UNCONFIRMED_STOP_PERSON_MS;
}

/**
 * Whether a run works. One that is held for a person does not, though its status stays live until its end is proven.
 * @param {{status: string, stopRequest?: object|null}} run
 * @param {number} now
 * @returns {boolean}
 */
export function isRunWorking(run, now) {
  return RUNNING_RUN_STATUSES.has(run.status) && !stopNeedsPerson(run, now);
}
