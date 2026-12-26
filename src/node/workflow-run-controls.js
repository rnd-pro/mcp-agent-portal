// What a stage run's Agent Pool tasks reported about the run controls of the owner decisions: the
// observed-model check (an unauthorized model stopped the run) and a suspension at a safe checkpoint
// (an owner pause). Pure readers of the runtime task records the task router keeps.

import { CRITICAL_ERRORS, isCriticalError } from '../../packages/agent-pool-mcp/src/runner/critical-errors.js';

function runTasks(run, runtimeTasks) {
  if (!(runtimeTasks instanceof Map)) return [];
  return [...new Set(run?.taskIds ?? [])].map(taskId => ({
    taskId,
    task: runtimeTasks.get(taskId) ?? null,
  })).filter(item => item.task);
}

/**
 * Update the run only when its tasks supply new evidence: the route of the profile that ran last, which a
 * fallback changes, and the billing. A mixed run cannot be attributed to one login, and expired tasks cannot
 * invalidate a previously settled observation.
 * @param {{routing?: Record<string, any>, taskIds?: string[]}} run
 * @param {Map<string, object>} runtimeTasks
 * @returns {object|null} updated route, or null for no change
 */
export function runtimeBillingRoute(run, runtimeTasks) {
  if (!run.taskIds?.length) return null;
  let tasks = runTasks(run, runtimeTasks);
  if (tasks.length !== new Set(run.taskIds).size) return null;
  let modes = new Set(tasks.map(({ task }) => task.routing?.billing));
  if (!modes.has('subscription') && !modes.has('api') && !modes.has('unknown')) return null;
  let billing = modes.size === 1 ? tasks[0].task.routing.billing : 'unknown';
  let route = { ...run.routing, ...tasks.at(-1).task.routing, billing };
  return ['billing', 'provider', 'model'].every(key => (run.routing?.[key] ?? null) === (route[key] ?? null)) ? null : route;
}

/**
 * The route check of the run's latest task that reported one, or null.
 * @param {object} run
 * @param {Map<string, object>} runtimeTasks
 * @returns {object|null}
 */
export function runtimeRouteCheck(run, runtimeTasks) {
  return runTasks(run, runtimeTasks).map(item => item.task.routeCheck).filter(check => check?.checked).at(-1) ?? null;
}

/**
 * The effort check of the run's latest task that reported one, or null.
 * @param {object} run
 * @param {Map<string, object>} runtimeTasks
 * @returns {object|null}
 */
export function runtimeEffortCheck(run, runtimeTasks) {
  return runTasks(run, runtimeTasks).map(item => item.task.effortCheck).filter(check => check?.requested || check?.effective).at(-1) ?? null;
}

/**
 * The route check that stopped the run on an unauthorized model, or null.
 * @param {object} run
 * @param {Map<string, object>} runtimeTasks
 * @returns {object|null}
 */
export function runtimeRouteStop(run, runtimeTasks) {
  let check = runtimeRouteCheck(run, runtimeTasks);
  return check?.action === 'stop' ? check : null;
}

/**
 * The critical error that ended the run's process, or null. A model stop comes from the route check; the
 * other reasons come from the task record Agent Pool reported with the violation.
 * @param {object} run
 * @param {Map<string, object>} runtimeTasks
 * @returns {{reason: string, message: string, check: object|null}|null}
 */
export function runtimeCriticalStop(run, runtimeTasks) {
  let modelCheck = runtimeRouteStop(run, runtimeTasks);
  if (modelCheck) return { reason: 'model_unauthorized', message: '', check: modelCheck };
  let violation = runTasks(run, runtimeTasks).map(item => item.task.routeViolation)
    .filter(item => isCriticalError(item?.reason)).at(-1) ?? null;
  return violation ? { reason: violation.reason, message: violation.message ?? '', check: null } : null;
}

/**
 * Whether Agent Pool started nothing, because it could not unpack the conversation the run goes on with.
 * @param {object} run
 * @param {Map<string, object>} runtimeTasks
 * @returns {boolean}
 */
export function runtimeUnpackFailed(run, runtimeTasks) {
  return runTasks(run, runtimeTasks).at(-1)?.task.unpackFailed === true;
}

/**
 * What a person reads when the same conversation could not be unpacked twice in a row.
 * @param {string} title
 * @param {string|null} error
 * @returns {string}
 */
export function unpackStopDetail(title, error) {
  // Agent Pool cuts a long error: end it with its last whole sentence.
  let reason = !error || error.endsWith('.') ? error ?? '' : error.slice(0, error.lastIndexOf('. ') + 1) || `${error}...`;
  return `"${title}" stopped: its packed conversation could not be unpacked twice in a row. ${reason} `
    + 'A busy lock or a full disk needs no repair of the archive. For a damaged one see "Damaged archive" in the README of '
    + 'workspace-lifecycle. Reply here once the named error is solved.';
}

/**
 * The decision a critical stop hands to a person or the orchestrator.
 * @param {string} cardId
 * @param {{reason: string, message: string, check: object|null}} stop
 * @returns {string}
 */
export function criticalStopDetail(cardId, stop) {
  if (stop.check) return routeStopDetail(cardId, stop.check);
  return [
    `Agent Pool ended the process of ${cardId}: ${CRITICAL_ERRORS[stop.reason]}`,
    stop.message,
    'The process was ended and the run is not retried. Agents cannot approve this.',
  ].filter(Boolean).join(' ');
}

/**
 * The decision a stopped run hands to a person: the model, the route and the ways out.
 * @param {string} cardId
 * @param {object} check
 * @returns {string}
 */
export function routeStopDetail(cardId, check) {
  let models = (check.unauthorized ?? []).join(', ') || 'an unknown model';
  return `Agent Pool stopped the run of ${cardId}: it used ${models} where its route requested ${check.requested ?? 'another model'}, and that model is not authorized. `
    + 'The run is not retried. Agents cannot authorize a model. Decide: change the route, or reject the card.';
}

/**
 * The checkpoint a paused run's task reached, or null when it has not reached one.
 * @param {object} run
 * @param {Map<string, object>} runtimeTasks
 * @returns {{taskId: string, reachedAt: number|null, reason: string|null, sessionId: string|null}|null}
 */
export function runtimeSuspension(run, runtimeTasks) {
  let reached = runTasks(run, runtimeTasks).filter(item => item.task.suspended).at(-1);
  if (!reached) return null;
  return {
    taskId: reached.taskId,
    reachedAt: reached.task.suspended.at ?? null,
    reason: reached.task.suspended.reason ?? null,
    sessionId: reached.task.suspended.sessionId ?? reached.task.sessionId ?? null,
  };
}
