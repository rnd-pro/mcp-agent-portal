// Rows the Portal itself writes to show its improvement proposals (improvement-proposals/tracker-rows.js). They
// describe work that already has its card, so no queue takes them, whatever a person sets on them.

const MIRROR_TASK_ID_PREFIX = 'portal-proposals:';

/**
 * @param {string} name
 * @returns {string} the stable task id of a mirror row
 */
export function mirrorTaskId(name) {
  return `${MIRROR_TASK_ID_PREFIX}${name}`;
}

/**
 * @param {string} taskId
 * @returns {boolean}
 */
export function isMirrorTaskId(taskId) {
  return String(taskId ?? '').trim().toLowerCase().startsWith(MIRROR_TASK_ID_PREFIX);
}
