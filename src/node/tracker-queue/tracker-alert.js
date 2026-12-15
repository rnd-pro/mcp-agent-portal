// Tracker alerts raised by a queue, each distinct reason, task and message once per queue.

/**
 * @param {(alert: import('./tracker-queue.js').TrackerAlert) => void} onAlert
 * @returns {(reason: string, message: string, taskId?: string) => void}
 */
export function createTrackerAlert(onAlert) {
  let alerted = new Set();
  return function alert(reason, message, taskId) {
    let key = `${reason}:${taskId ?? ''}:${message}`;
    if (alerted.has(key)) return;
    alerted.add(key);
    onAlert({
      type: 'tracker',
      reason,
      message,
      taskId,
    });
  };
}
