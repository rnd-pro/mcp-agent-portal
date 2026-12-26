// The outcome of an Agent Pool stop or cancel call. A stop is confirmed only when Agent Pool attaches proof that
// every recorded process of the task tree has ended (structuredContent.stop.ended). An error result, a missing
// proof, or a process still alive or unknown leave the stop unconfirmed.

/**
 * @param {{isError?: boolean, content?: Array<{text?: string}>, structuredContent?: {stop?: {ended?: boolean, reason?: string|null}}}|null|undefined} result
 * @returns {string|null} the reason the stop is not confirmed, or null when Agent Pool proved the end
 */
export function stopCallFailure(result) {
  if (result?.isError) return result.content?.[0]?.text ?? 'Agent Pool returned an error without text.';
  let stop = result?.structuredContent?.stop;
  if (stop?.ended === true) return null;
  return stop?.reason ? `Agent Pool could not confirm the end: ${stop.reason.replace(/\.+$/, '')}.` : 'Agent Pool did not confirm the end of the process.';
}

/**
 * @param {{structuredContent?: {stop?: {processes?: Array<object>}}}|null|undefined} result
 * @returns {Array<{pid: number, state: string, startedAt: number|null, name: string|null}>}
 */
function stopCallProcesses(result) {
  return result?.structuredContent?.stop?.processes ?? [];
}

/**
 * The machine reason Agent Pool attaches to a stop answer (for example `task_not_found`), or null. Read from the
 * structured answer, never from the message text.
 *
 * @param {{structuredContent?: {stop?: {reason?: string|null}}}|null|undefined} result
 * @returns {string|null}
 */
export function stopCallReason(result) {
  return result?.structuredContent?.stop?.reason ?? null;
}

/**
 * Asks Agent Pool to end one task and reports the call's outcome. `reason` is Agent Pool's machine reason when it
 * answered, and null when the call did not reach it.
 *
 * @param {{requestFromChild: Function}} pm
 * @param {'finish_task'|'cancel_task'} toolName
 * @param {string} taskId
 * @returns {Promise<{failure: string|null, processes: Array<object>, reason: string|null}>}
 */
export async function requestTaskEnd(pm, toolName, taskId) {
  try {
    let result = await pm.requestFromChild('agent-pool', 'tools/call', {
      name: toolName,
      arguments: { task_id: taskId },
    }, 60_000);
    return {
      failure: stopCallFailure(result),
      processes: stopCallProcesses(result),
      reason: stopCallReason(result),
    };
  } catch (error) {
    return { failure: error.message, processes: [], reason: null };
  }
}
