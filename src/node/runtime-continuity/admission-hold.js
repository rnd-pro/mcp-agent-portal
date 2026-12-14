// A runtime drain holds admission in this backend process: the board admits no queued work and starts no
// orchestrator turn, and the tracker queue makes no poll (no claim, no row write), until the hold is
// released or the process ends. The hold is deliberately not persisted: the next generation and a
// rolled-back previous one both start without it.

/** @type {{reason: string, drainId: string, since: number}|null} */
let hold = null;

/**
 * @param {{reason: string, drainId: string, since?: number}} value
 */
export function setAdmissionHold(value) {
  hold = {
    reason: value.reason,
    drainId: value.drainId,
    since: value.since ?? Date.now(),
  };
}

export function clearAdmissionHold() {
  hold = null;
}

/** @returns {{reason: string, drainId: string, since: number}|null} */
export function admissionHold() {
  return hold;
}
