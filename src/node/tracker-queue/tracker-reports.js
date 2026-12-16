// What the tracker queue reads from its dispatcher about a run, and what one poll reports.

/** @typedef {'running' | 'waiting' | 'done' | 'failed' | 'unknown'} TrackerRunState */

/**
 * A run's state, optionally with what to write back once it finished.
 * @typedef {object} TrackerRunReport
 * @property {TrackerRunState} state
 * @property {number|null} [revision] the input revision the run's result belongs to
 * @property {string} [output] where the run's output lives (the mapped output field)
 * @property {string} [notification] result message for people (overrides the configured template)
 * @property {number} [progress] run progress in percent, shown on the row
 * @property {string} [stage] one line for people: the active column and child, or the wait reason
 * @property {string} [kind] why a waiting run waits: 'decision' (a person must decide) or another wait
 * @property {string} [reason] what a waiting run waits for, or why a failed run failed; shown to people
 * @property {{ key: string, text: string }} [answer] the orchestrator's answer for the owner, written to the row once
 */

/**
 * @typedef {object} PollResult
 * @property {boolean} busy another process of this installation is polling the same source
 * @property {Array<{ taskId: string, rowKey: string, sessionId: string }>} claimed
 * @property {Array<{ taskId: string, state: string, reason?: string }>} finished
 * @property {Array<{ taskId: string, rowKey: string, reason: string, duplicateOf?: string }>} skipped
 * @property {Array<{ taskId: string, kind: string, revision: number }>} events logical events delivered
 */

/**
 * @param {TrackerRunState | TrackerRunReport} value
 * @returns {TrackerRunReport}
 */
export function runReport(value) {
  return typeof value === 'string' ? {
    state: value,
  } : value;
}

export function emptyResult(busy = false) {
  return {
    busy,
    claimed: [],
    finished: [],
    skipped: [],
    events: [],
  };
}
