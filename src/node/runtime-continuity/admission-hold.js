// A runtime drain holds admission in this backend process: the board admits no queued work and starts no
// orchestrator turn, and the tracker queue makes no poll (no claim, no row write), until the hold is
// released or the process ends. The hold is deliberately not persisted: the next generation and a
// rolled-back previous one both start without it.

/** @type {{reason: string, drainId: string, since: number}|null} */
let hold = null;
let admissions = new Set();

/** @returns {(() => void)|null} release the admission, or null when held */
export function beginBoardAdmission() {
  if (hold) return null;
  let finish;
  let pending = new Promise(resolve => { finish = resolve; });
  admissions.add(pending);
  return () => {
    admissions.delete(pending);
    finish();
  };
}

/** @returns {Promise<void>} */
export async function settleBoardAdmissions() {
  await Promise.all(admissions);
}

/**
 * @param {{reason: string, drainId: string, since?: number}} value
 */
export function setAdmissionHold(value) {
  if (hold) throw new Error(`A runtime drain (${hold.drainId}) already holds admission.`);
  hold = {
    reason: value.reason,
    drainId: value.drainId,
    since: value.since ?? Date.now(),
  };
}

/** @param {string} [drainId] */
export function clearAdmissionHold(drainId) {
  if (drainId && hold?.drainId !== drainId) return false;
  hold = null;
  return true;
}

/** @returns {{reason: string, drainId: string, since: number}|null} */
export function admissionHold() {
  return hold;
}
