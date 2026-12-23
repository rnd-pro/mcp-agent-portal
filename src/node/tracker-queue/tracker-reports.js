// What the tracker queue reads from its dispatcher about a run, and what one poll reports.

/** @typedef {'running' | 'waiting' | 'done' | 'failed' | 'unknown'} TrackerRunState */

/**
 * A run's state, optionally with what to write back once it finished.
 * @typedef {object} TrackerRunReport
 * @property {TrackerRunState} state
 * @property {number|null} [revision] the input revision the run's result belongs to
 * @property {string} [output] where the run's output lives (the mapped output field)
 * @property {string} [notification] result message for people (overrides the configured template)
 * @property {string} [commitId]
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

/**
 * @param {PollResult} result
 * @param {{ taskId: string, rowKey: string }} task
 * @param {string} reason
 */
export function skip(result, { taskId, rowKey }, reason) {
  result.skipped.push({
    taskId,
    rowKey,
    reason,
  });
}

/**
 * @param {boolean} [busy]
 * @returns {PollResult}
 */
export function emptyResult(busy = false) {
  return {
    busy,
    claimed: [],
    finished: [],
    skipped: [],
    events: [],
  };
}

const CANNOT_RUN_WAITS = new Set(['dependency', 'paused', 'hold', 'guard']);
const ROLLUP_ENTRY_LIMIT = 160;
const ROLLUP_LIMIT = 400;

/**
 * @param {TrackerRunReport} report
 * @returns {'person' | 'blocked' | 'able'}
 */
export function childRunState(report) {
  if (report.kind === 'decision') return 'person';
  return CANNOT_RUN_WAITS.has(report.kind) ? 'blocked' : 'able';
}

function firstLineClipped(text, limit) {
  let line = String(text ?? '').split('\n')[0].trim();
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
}

/**
 * @param {Array<{id: string, title: string, state: string, question?: string, guard?: TrackerRunReport}>} children
 * @returns {TrackerRunReport | null}
 */
export function waitingRollupReport(children) {
  if (children.some(child => child.state === 'able')) return null;
  let waiting = children
    .filter(child => child.state === 'person')
    .sort((a, b) => a.id.localeCompare(b.id));
  if (!waiting.length) return children.find(child => child.guard)?.guard ?? null;
  let entries = [];
  let length = 0;
  for (let child of waiting) {
    let title = firstLineClipped(child.title, ROLLUP_ENTRY_LIMIT);
    let entry = `${title}: ${firstLineClipped(child.question, ROLLUP_ENTRY_LIMIT)}`;
    let remaining = waiting.length - entries.length - 1;
    let suffix = remaining ? `; ${remaining} more` : '';
    if (length + entry.length + suffix.length > ROLLUP_LIMIT) break;
    entries.push(entry);
    length += entry.length + 2;
  }
  let left = waiting.length - entries.length;
  return {
    state: 'waiting',
    kind: 'decision',
    reason: [...entries, ...(left ? [`${left} more`] : [])].join('; '),
  };
}
