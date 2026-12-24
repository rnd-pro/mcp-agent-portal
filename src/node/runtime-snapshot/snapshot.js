// The runtime snapshot: one timed picture of the computer and of the work, read without a model. The orchestrator
// prompt, get_orchestrator_status and the cost reporting of #120 read this one object. Each reading carries its own
// time and a reason when it is missing; a missing value is never reported as 0.

export const SAMPLE_LIMIT_MS = 150_000;
export const UPDATE_LIMIT_MS = 2 * 60 * 60_000;
const PROMPT_LIST_CAP = 3;
export const STATUS_LIST_CAP = 5;

/**
 * @typedef {object} Reading
 * @property {number|null} value null when missing
 * @property {string|null} unit
 * @property {number|null} at epoch ms of the reading, null when unknown
 * @property {string|null} reason why the value is missing, else null
 */

/**
 * @typedef {object} RuntimeItem
 * @property {'agent'|'browser'|'test'|'build'|'server'} kind
 * @property {number|null} pid
 * @property {number|null} startedAt
 * @property {string|null} projectId the project name the run recorded; for operations this is a label, not the Portal id
 * @property {string|null} taskId
 * @property {string|null} cardId the workflow card of the task; null when unknown
 * @property {string|null} agent
 * @property {'running'|'queued'|'left_over'|'unknown'} state unknown: the process could not be read, so it is neither running nor left over
 */

/**
 * @typedef {object} RuntimeSnapshot
 * @property {number} takenAt
 * @property {{durationMs: Reading, joinMs: Reading, failure: string|null}} sampler
 * @property {{loadRatio: Reading}} cpu
 * @property {{availableMb: Reading, totalMb: Reading}} memory
 * @property {{usedMb: Reading, totalMb: Reading}} swap
 * @property {{freeMb: Reading}} disk
 * @property {{running: Reading, items: RuntimeItem[], otherProjects: number}} agents
 * @property {{waiting: Reading}} queue
 * @property {{tests: {running: Reading, queued: Reading}, builds: {running: Reading, queued: Reading}, servers: {running: Reading}, items: RuntimeItem[], otherProjects: number}} operations
 * @property {{items: RuntimeItem[], totals: {running: Reading, leftOver: Reading}, notAttributed: Reading, unattributed: Array<{pid: number, startedAt: number, name: string}>, otherProjects: number}} browsers
 * @property {{version: Reading, commit: Reading, update: {state: Reading, checkedAt: Reading}}} app
 * @property {{items: object[], otherProjects: number}} pausedRuns paused workflow runs: state and observed end times
 * @property {{kind: 'main'}|{kind: 'project', projectId: string}|{kind: 'totals'}} scope
 */

/**
 * @param {number|null|undefined} value
 * @param {string|null} unit
 * @param {number|null|undefined} at
 * @param {string} [reason]
 * @returns {Reading}
 */
export function reading(value, unit, at, reason = 'not measured') {
  let known = value !== null && value !== undefined && !(typeof value === 'number' && !Number.isFinite(value));
  return {
    value: known ? value : null,
    unit: unit ?? null,
    at: Number.isFinite(at) ? at : null,
    reason: known ? null : reason,
  };
}

/**
 * @param {Reading} item
 * @param {number} now
 * @param {number} limitMs
 * @returns {'fresh'|'old'|'unknown'}
 */
export function freshness(item, now, limitMs) {
  if (item.value === null) return 'unknown';
  if (item.at === null || now - item.at > limitMs) return 'old';
  return 'fresh';
}

/**
 * @param {number|null} ms
 * @returns {string}
 */
export function clock(ms) {
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(11, 19)}Z` : 'time unknown';
}

/**
 * The clock of a time, with its date when it is not the day of `now`.
 * @param {number|null} ms
 * @param {number} now
 * @returns {string}
 */
export function clockAt(ms, now) {
  if (!Number.isFinite(ms)) return 'time unknown';
  let sameDay = new Date(ms).toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10);
  return sameDay ? clock(ms) : `${new Date(ms).toISOString().slice(0, 10)} ${clock(ms)}`;
}

/**
 * @param {number|null} value
 * @param {string} unit
 * @returns {string}
 */
function amount(value, unit) {
  return unit === 'MB' ? `${(value / 1024).toFixed(1)} GB` : `${value}${unit ? ` ${unit}` : ''}`;
}

/**
 * One reading as text: `value (time)`, `value (time, old)`, or `unknown (reason)`.
 * @param {Reading} item
 * @param {number} now
 * @param {{limitMs: number, format?: (value: number) => string}} options
 * @returns {string}
 */
export function readingText(item, now, { limitMs, format = value => String(value) }) {
  if (item.value === null) return `unknown (${item.reason})`;
  if (item.at === null) return `${format(item.value)} (time unknown)`;
  let old = freshness(item, now, limitMs) === 'old';
  return `${format(item.value)} (${clock(item.at)}${old ? ', old' : ''})`;
}

/**
 * The snapshot as the scope may see it. MAIN sees every project; a project orchestrator sees the computer's totals
 * and only its own project's items, and only a count of the rest; a caller that cannot be verified sees totals only.
 * @param {RuntimeSnapshot} snapshot
 * @param {{kind: 'main'}|{kind: 'project', projectId: string}|{kind: 'totals'}} scope
 * @returns {RuntimeSnapshot}
 */
export function scopeRuntimeSnapshot(snapshot, scope) {
  if (scope.kind === 'main') return { ...snapshot, scope };
  let own = item => scope.kind === 'project' && item.projectId === scope.projectId;
  let split = list => list.filter(own);
  let agents = split(snapshot.agents.items);
  let operations = split(snapshot.operations.items);
  let browsers = split(snapshot.browsers.items);
  let pausedRuns = split(snapshot.pausedRuns.items);
  return {
    ...snapshot,
    scope,
    pausedRuns: {
      items: pausedRuns,
      otherProjects: snapshot.pausedRuns.items.length - pausedRuns.length,
    },
    agents: {
      ...snapshot.agents,
      items: agents,
      otherProjects: snapshot.agents.items.length - agents.length,
    },
    operations: {
      ...snapshot.operations,
      items: operations,
      otherProjects: snapshot.operations.items.length - operations.length,
    },
    browsers: {
      ...snapshot.browsers,
      items: browsers,
      unattributed: [],
      otherProjects: snapshot.browsers.items.length - browsers.length,
    },
  };
}

/**
 * The same snapshot with each item list capped; the counts stay complete.
 * @param {RuntimeSnapshot} snapshot
 * @param {number} cap
 * @returns {RuntimeSnapshot}
 */
export function limitRuntimeItems(snapshot, cap = STATUS_LIST_CAP) {
  return {
    ...snapshot,
    agents: { ...snapshot.agents, items: snapshot.agents.items.slice(0, cap) },
    operations: { ...snapshot.operations, items: snapshot.operations.items.slice(0, cap) },
    browsers: {
      ...snapshot.browsers,
      items: snapshot.browsers.items.slice(0, cap),
      unattributed: snapshot.browsers.unattributed.slice(0, cap),
    },
    pausedRuns: { ...snapshot.pausedRuns, items: snapshot.pausedRuns.items.slice(0, cap) },
  };
}

/**
 * The cause of a failure on one short line.
 * @param {unknown} error
 * @returns {string}
 */
export function shortReason(error) {
  let text = error instanceof Error ? error.message : String(error);
  return text.split('\n', 1)[0].slice(0, 160) || 'no reason given';
}

/**
 * The block for a turn or a status reader when the snapshot could not be built.
 * @param {unknown} error
 * @returns {string}
 */
export function unknownRuntimeText(error) {
  return `Runtime snapshot at unknown time: the state of the computer and of the work is unknown (${shortReason(error)}). Unknown means not measured, never zero.`;
}

const STATE_ORDER = { left_over: 0, running: 1, unknown: 2, queued: 3 };

/**
 * @param {RuntimeSnapshot} snapshot
 * @returns {RuntimeItem[]}
 */
function orderedItems(snapshot) {
  return [...snapshot.browsers.items, ...snapshot.operations.items, ...snapshot.agents.items]
    .sort((a, b) => (STATE_ORDER[a.state] ?? 1) - (STATE_ORDER[b.state] ?? 1));
}

/**
 * @param {RuntimeItem} item
 * @returns {string}
 */
function itemText(item) {
  let owner = [
    item.projectId ? `project ${item.projectId}` : null,
    item.taskId ? `task ${item.taskId}` : null,
    item.cardId ? `card ${item.cardId}` : null,
  ].filter(Boolean).join(', ') || 'owner not recorded';
  let subject = item.kind === 'agent' ? `agent ${item.agent ?? 'unknown'}` : `${item.kind}`;
  let process = item.pid ? `, pid ${item.pid} started ${clock(item.startedAt)}` : '';
  let state = {
    left_over: `left over from its finished run: ${subject}`,
    running: `running ${subject}`,
    unknown: `${subject} of unknown state`,
    queued: `queued ${subject}`,
  }[item.state];
  return `${state}${process}, ${owner}`;
}

/**
 * Paused runs as one count line and their own item lines, apart from the process lists. A held lease is not an
 * occupied slot, and the text says so.
 * @param {{items: object[], otherProjects: number}} group
 * @param {number} now
 * @param {boolean} full
 * @returns {string[]}
 */
function pausedLines(group, now, full) {
  let total = group.items.length + group.otherProjects;
  let awaiting = group.items.filter(item => item.state === 'paused, awaiting resume').length;
  let pausing = group.items.filter(item => item.state.startsWith('pausing')).length;
  let cap = full ? Infinity : PROMPT_LIST_CAP;
  let shown = group.items.slice(0, cap).map(item => `- ${pausedText(item, now)}`);
  let hidden = group.items.length - shown.length;
  let head = `- Paused runs: ${total}${total ? ` (awaiting resume ${awaiting}, pausing ${pausing})` : ''}; a held lease does not mean an occupied agent slot${group.otherProjects ? `, ${group.otherProjects} not in this project` : ''}`;
  return [head, ...shown, ...(hidden > 0 ? [`  +${hidden} more paused runs, see get_orchestrator_status.`] : [])];
}

/**
 * @param {number|null} value
 * @param {string|null} reason
 * @param {number} now
 * @returns {string}
 */
function timeFact(value, reason, now) {
  return value === null ? `unknown (${reason})` : clockAt(value, now);
}

/**
 * @param {object} item a paused run item of the snapshot
 * @param {number} now
 * @returns {string}
 */
function pausedText(item, now) {
  let lease = item.lease;
  let leaseText = lease.state === 'none'
    ? 'no card lease'
    : `card lease ${lease.state === 'expired' ? 'expired at' : 'held until'} ${timeFact(lease.expiresAt.value, lease.expiresAt.reason, now)}${lease.otherRun ? `, held by run ${lease.runId}` : ''}`;
  let owner = [
    item.projectId ? `project ${item.projectId}` : null,
    item.cardId ? `card ${item.cardId}` : null,
    item.taskId ? `task ${item.taskId}` : null,
  ].filter(Boolean).join(', ') || 'owner not recorded';
  return `paused run ${item.runId} (${owner}): ${item.state}; checkpoint ${timeFact(item.checkpointAt.value, item.checkpointAt.reason, now)}; process exit ${timeFact(item.processExitAt.value, item.processExitAt.reason, now)}; slot released ${timeFact(item.slotReleasedAt.value, item.slotReleasedAt.reason, now)}; ${leaseText}; agent slot ${item.agentSlot}`;
}

/**
 * The block for the orchestrator prompt and for status readers: about 15 lines, one line per group. Item lines are
 * capped in the prompt and complete with `full`.
 * @param {RuntimeSnapshot} snapshot already scoped
 * @param {number} now
 * @param {{full?: boolean}} [options]
 * @returns {string}
 */
export function renderRuntimeSnapshotText(snapshot, now, { full = false } = {}) {
  let scopeText = {
    main: 'all projects',
    project: `${snapshot.scope.projectId ? `project ${snapshot.scope.projectId}` : 'this project'}; computer totals; items not in this project counted only`,
    totals: 'computer totals only; the caller could not be verified',
  }[snapshot.scope.kind];
  let sample = { limitMs: SAMPLE_LIMIT_MS };
  let items = orderedItems(snapshot);
  let cap = full ? Infinity : PROMPT_LIST_CAP;
  let lists = items.slice(0, cap).map(item => `- ${itemText(item)}`);
  let hidden = items.length - lists.length;
  let unattributed = snapshot.browsers.unattributed;
  let shownUnattributed = unattributed.slice(0, cap);
  let unattributedText = shownUnattributed.map(entry => `browser pid ${entry.pid} started ${clock(entry.startedAt)} (${entry.name})`).join('; ');
  let unattributedMore = unattributed.length - shownUnattributed.length;
  let otherAgents = snapshot.agents.otherProjects ? `, ${snapshot.agents.otherProjects} not in this project` : '';
  let otherBrowsers = snapshot.browsers.otherProjects ? `, ${snapshot.browsers.otherProjects} not in this project` : '';
  let update = snapshot.app.update;
  let checked = update.checkedAt.value === null
    ? `unknown (${update.checkedAt.reason})`
    : `${clock(update.checkedAt.at)}${freshness(update.checkedAt, now, UPDATE_LIMIT_MS) === 'old' ? ', old' : ''}`;
  let operations = snapshot.operations;
  let paused = pausedLines(snapshot.pausedRuns, now, full);
  return [
    `Runtime snapshot at ${clock(snapshot.takenAt)}, ${scopeText}. Values sampled over ${SAMPLE_LIMIT_MS / 1000} s ago are old; the update check is old after ${UPDATE_LIMIT_MS / 3_600_000} h. Unknown means not measured, never zero.`,
    `- Processor: load ratio per CPU ${readingText(snapshot.cpu.loadRatio, now, { ...sample, format: value => value.toFixed(2) })}`,
    `- Memory: available ${readingText(snapshot.memory.availableMb, now, { ...sample, format: value => amount(value, 'MB') })} of ${readingText(snapshot.memory.totalMb, now, { limitMs: Infinity, format: value => amount(value, 'MB') })}; Swap: used ${readingText(snapshot.swap.usedMb, now, { ...sample, format: value => amount(value, 'MB') })} of ${readingText(snapshot.swap.totalMb, now, { limitMs: Infinity, format: value => amount(value, 'MB') })}`,
    `- Disk: free ${readingText(snapshot.disk.freeMb, now, { ...sample, format: value => amount(value, 'MB') })}`,
    `- Agents running: ${readingText(snapshot.agents.running, now, { ...sample, format: String })} on this computer${otherAgents}`,
    `- Queue waiting for an agent slot: ${readingText(snapshot.queue.waiting, now, { ...sample, format: String })}`,
    ...paused,
    `- Operations registered with Agent Pool: tests ${readingText(operations.tests.running, now, { ...sample, format: value => `${value} running` })}, ${readingText(operations.tests.queued, now, { ...sample, format: value => `${value} queued` })}; builds ${readingText(operations.builds.running, now, { ...sample, format: value => `${value} running` })}, ${readingText(operations.builds.queued, now, { ...sample, format: value => `${value} queued` })}; servers ${readingText(operations.servers.running, now, { ...sample, format: value => `${value} running` })}${operations.otherProjects ? `, ${operations.otherProjects} not in this project` : ''}`,
    `- Browsers: ${readingText(snapshot.browsers.totals.running, now, { ...sample, format: value => `${value} running` })}, ${readingText(snapshot.browsers.totals.leftOver, now, { ...sample, format: value => `${value} left over from finished runs` })}${otherBrowsers}`,
    `- Not attributed browsers: ${readingText(snapshot.browsers.notAttributed, now, { ...sample, format: String })}${unattributedText ? `; ${unattributedText}${unattributedMore > 0 ? ` (+${unattributedMore} more)` : ''}` : (snapshot.scope.kind === 'main' ? '' : ' (pids listed for the Workspace Coordinator only)')}`,
    `- App: version ${readingText(snapshot.app.version, now, { limitMs: Infinity, format: String })}, commit ${readingText(snapshot.app.commit, now, { limitMs: Infinity, format: String })}; update state ${readingText(update.state, now, { limitMs: UPDATE_LIMIT_MS, format: String })}, checked ${checked}`,
    `- Sampler: last reading ${readingText(snapshot.sampler.durationMs, now, { ...sample, format: value => `took ${Math.round(value)} ms in the worker` })}, joined in ${readingText(snapshot.sampler.joinMs, now, { ...sample, format: value => `${Math.round(value)} ms on the app thread` })}${snapshot.sampler.failure ? `; failure now: ${snapshot.sampler.failure}` : ''}`,
    ...lists,
    `Lists give no permission to stop anything; a process not attributed is never safe to stop by this view.${hidden > 0 ? ` +${hidden} more, see get_orchestrator_status.` : ''}`,
  ].join('\n');
}
