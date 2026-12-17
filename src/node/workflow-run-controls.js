// What a stage run's Agent Pool tasks reported about the run controls of the owner decisions: the
// observed-model check (an unauthorized model stopped the run) and a suspension at a safe checkpoint
// (an owner pause). Pure readers of the runtime task records the task router keeps.

function runTasks(run, runtimeTasks) {
  if (!(runtimeTasks instanceof Map)) return [];
  return [...new Set(run?.taskIds ?? [])].map(taskId => ({
    taskId,
    task: runtimeTasks.get(taskId) ?? null,
  })).filter(item => item.task);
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
 * The decision a stopped run hands to a person: the model, the route and the ways out.
 * @param {string} cardId
 * @param {object} check
 * @returns {string}
 */
export function routeStopDetail(cardId, check) {
  let models = (check.unauthorized ?? []).join(', ') || 'an unknown model';
  return `Agent Pool stopped the run of ${cardId}: it used ${models} where its route requested ${check.requested ?? 'another model'}, and that model is not authorized. `
    + 'The run is not retried. Decide: add a model authorization, change the route, or reject the card.';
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
