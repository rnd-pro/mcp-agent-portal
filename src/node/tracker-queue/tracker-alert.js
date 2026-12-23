// Tracker alerts raised by a queue, each distinct reason, task and message once per queue.

/**
 * @param {(alert: import('./tracker-queue.js').TrackerAlert) => void} onAlert
 * @returns {((reason: string, message: string, taskId?: string) => void) & { forget: (reason: string, taskId?: string) => void }}
 *   `forget` once the reason is over, so its next occurrence is raised again
 */
export function createTrackerAlert(onAlert) {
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

  return Object.assign(alert, {
    forget(reason, taskId) {
      for (let key of alerted) if (key.startsWith(`${reason}:${taskId ?? ''}:`)) alerted.delete(key);
    },
  });
}
