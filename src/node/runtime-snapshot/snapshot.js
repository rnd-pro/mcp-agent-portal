// The runtime snapshot: one timed picture of the computer and of the work, read without a model. The orchestrator
// prompt, get_orchestrator_status and the cost reporting of #120 read this one object. Each reading carries its own
// time and a reason when it is missing; a missing value is never reported as 0.

export const SAMPLE_LIMIT_MS = 150_000;
export const UPDATE_LIMIT_MS = 2 * 60 * 60_000;
const PROMPT_LIST_CAP = 3;
const PROMPT_TEXT_LIMIT = 6_000;
const FULL_TEXT_LIMIT = 40_000;
const UNATTRIBUTED_TEXT_CAP = 20;
const NAME_LIMIT = 80;
const REASON_LIMIT = 200;
// Room for the closing line with its notes.
const NOTE_ROOM = 300;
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
 * @property {{heapUsed: Reading, heapLimit: Reading, rss: Reading, chatWritesWaiting: Reading}} backend the backend process: heap of the app thread (MB), its heap limit (MB), resident memory of the whole process (MB), chat files not yet on disk
 * @property {{count: Reading, items: object[], otherProjects: number}} pausedRuns paused workflow runs: state and observed end times
 * @property {{count: Reading, items: Array<{cardId: string, projectId: string|null, since: number, reason: string}>, otherProjects: number}} stoppedCards open cards that nothing continues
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
 * A recorded name (project, task, card, agent, run) as one short line: whatever it holds, it cannot start a line of
 * its own in a prompt, reorder the text or fill the context.
 * @param {unknown} value
 * @param {number} [limit]
 * @returns {string|null}
 */
export function nameText(value, limit = NAME_LIMIT) {
  if (value === null || value === undefined) return null;
  let characters = [...String(value).slice(0, limit * 8).replace(/[\p{C}\p{Z}]+/gu, ' ').trim()];
  if (!characters.length) return 'unreadable name';
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : characters.join('');
}

/**
 * @template {object} T
 * @param {T} item
 * @returns {T}
 */
function withSafeNames(item) {
  let next = /** @type {any} */ ({ ...item });
  for (let field of ['projectId', 'taskId', 'cardId', 'agent', 'runId']) {
    if (field in next) next[field] = nameText(next[field]);
  }
  if (next.reason) next.reason = nameText(next.reason, REASON_LIMIT);
  if (next.taskIds) next.taskIds = next.taskIds.slice(0, 20).map(taskId => nameText(taskId));
  if (next.lease) next.lease = { ...next.lease, runId: nameText(next.lease.runId) };
  return next;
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
  if (item.value === null) return `unknown (${nameText(item.reason, 120)})`;
  if (item.at === null) return `${format(item.value)} (time unknown)`;
  let old = freshness(item, now, limitMs) === 'old';
  return `${format(item.value)} (${clockAt(item.at, now)}${old ? ', old' : ''})`;
}

/**
 * The snapshot as the scope may see it. MAIN sees every project; a project orchestrator sees the computer's totals
 * and only its own project's items, and only a count of the rest; a caller that cannot be verified sees totals only.
 * Names are made safe here, so neither the text nor the status answer holds a raw one.
 * @param {RuntimeSnapshot} snapshot
 * @param {{kind: 'main'}|{kind: 'project', projectId: string}|{kind: 'totals'}} scope
 * @returns {RuntimeSnapshot}
 */
export function scopeRuntimeSnapshot(snapshot, scope) {
  let own = item => scope.kind === 'main' || (scope.kind === 'project' && item.projectId === scope.projectId);
  let split = list => list.filter(own).map(withSafeNames);
  let agents = split(snapshot.agents.items);
  let operations = split(snapshot.operations.items);
  let browsers = split(snapshot.browsers.items);
  let pausedRuns = split(snapshot.pausedRuns.items);
  let stoppedCards = split(snapshot.stoppedCards.items);
  return {
    ...snapshot,
    scope: scope.kind === 'project' ? { ...scope, projectId: nameText(scope.projectId) } : scope,
    pausedRuns: {
      ...snapshot.pausedRuns,
      items: pausedRuns,
      otherProjects: snapshot.pausedRuns.items.length - pausedRuns.length,
    },
    stoppedCards: {
      ...snapshot.stoppedCards,
      items: stoppedCards,
      otherProjects: snapshot.stoppedCards.items.length - stoppedCards.length,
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
      unattributed: scope.kind === 'main' ? snapshot.browsers.unattributed : [],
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
    stoppedCards: { ...snapshot.stoppedCards, items: snapshot.stoppedCards.items.slice(0, cap) },
  };
}

/**
 * The block for a turn or a status reader when the snapshot could not be built.
 * @param {string} reason a fixed text (reportFailure)
 * @returns {string}
 */
export function unknownRuntimeText(reason) {
  return `Runtime snapshot at unknown time: the state of the computer and of the work is unknown (${reason}). Unknown means not measured, never zero.`;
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
 * @param {number} now
 * @returns {string}
 */
function itemText(item, now) {
  let owner = [
    item.projectId ? `project ${item.projectId}` : null,
    item.taskId ? `task ${item.taskId}` : null,
    item.cardId ? `card ${item.cardId}` : null,
  ].filter(Boolean).join(', ') || 'owner not recorded';
  let subject = item.kind === 'agent' ? `agent ${item.agent ?? 'unknown'}` : `${item.kind}`;
  let process = item.pid ? `, pid ${item.pid} started ${clockAt(item.startedAt, now)}` : '';
  let state = {
    left_over: `left over from its finished run: ${subject}`,
    running: `running ${subject}`,
    unknown: `${subject} of unknown state`,
    queued: `queued ${subject}`,
  }[item.state];
  return `${state}${process}, ${owner}`;
}

/**
 * The count line of the paused runs. A held lease is not an occupied slot, and the text says so.
 * @param {{count: Reading, items: object[], otherProjects: number}} group
 * @param {number} now
 * @returns {string}
 */
function pausedCountLine(group, now) {
  let awaiting = group.items.filter(item => item.state === 'paused, awaiting resume').length;
  let pausing = group.items.filter(item => item.state.startsWith('pausing')).length;
  let states = group.items.length ? `, awaiting resume ${awaiting}, pausing ${pausing}` : '';
  let others = group.otherProjects ? `, ${group.otherProjects} not in this project` : '';
  return `- Paused runs: ${readingText(group.count, now, { limitMs: SAMPLE_LIMIT_MS, format: String })}${states}${others}; a held lease does not mean an occupied agent slot`;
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
 * @param {{cardId: string, projectId: string|null, since: number, reason: string}} item
 * @param {number} now
 * @returns {string}
 */
function stoppedText(item, now) {
  return `stopped card ${item.cardId}${item.projectId ? ` (project ${item.projectId})` : ''} since ${clockAt(item.since, now)}: ${item.reason}`;
}

/**
 * The item lines that fit into `room` characters.
 * @param {string[]} lines
 * @param {number} room
 * @returns {string[]}
 */
function linesWithin(lines, room) {
  let used = 0;
  let end = lines.findIndex(line => {
    used += line.length + 1;
    return used > room;
  });
  return end === -1 ? lines : lines.slice(0, end);
}

/**
 * The block for the orchestrator prompt and for status readers: about 15 lines, one line per group. Item lines are
 * capped in the prompt and longer with `full`. The text has a fixed limit: the totals always stay, item lines that do
 * not fit are left out with a note.
 * @param {RuntimeSnapshot} snapshot already scoped
 * @param {number} now
 * @param {{full?: boolean}} [options]
 * @returns {string}
 */
export function renderRuntimeSnapshotText(snapshot, now, { full = false } = {}) {
  let scopeText = {
    main: 'all projects',
    project: `${'projectId' in snapshot.scope && snapshot.scope.projectId ? `project ${snapshot.scope.projectId}` : 'this project'}; computer totals; items not in this project counted only`,
    totals: 'computer totals only; the caller could not be verified',
  }[snapshot.scope.kind];
  let sample = { limitMs: SAMPLE_LIMIT_MS };
  let items = orderedItems(snapshot);
  let cap = full ? Infinity : PROMPT_LIST_CAP;
  // Items have no time of their own: they were seen when the snapshot was taken.
  let seen = now - snapshot.takenAt > SAMPLE_LIMIT_MS ? ` (seen ${clockAt(snapshot.takenAt, now)}, old)` : '';
  let pausedItems = snapshot.pausedRuns.items;
  let stoppedItems = snapshot.stoppedCards.items;
  let lists = [
    ...stoppedItems.slice(0, cap).map(item => `- ${stoppedText(item, now)}${seen}`),
    ...pausedItems.slice(0, cap).map(item => `- ${pausedText(item, now)}${seen}`),
    ...items.slice(0, cap).map(item => `- ${itemText(item, now)}${seen}`),
  ];
  let hidden = items.length + pausedItems.length + stoppedItems.length - lists.length;
  let unattributed = snapshot.browsers.unattributed;
  let shownUnattributed = unattributed.slice(0, Math.min(cap, UNATTRIBUTED_TEXT_CAP));
  let unattributedText = shownUnattributed.map(entry => `browser pid ${entry.pid} started ${clockAt(entry.startedAt, now)} (${nameText(entry.name)})${seen}`).join('; ');
  let unattributedMore = unattributed.length - shownUnattributed.length;
  let otherAgents = snapshot.agents.otherProjects ? `, ${snapshot.agents.otherProjects} not in this project` : '';
  let otherBrowsers = snapshot.browsers.otherProjects ? `, ${snapshot.browsers.otherProjects} not in this project` : '';
  let update = snapshot.app.update;
  let checked = update.checkedAt.value === null
    ? `unknown (${update.checkedAt.reason})`
    : `${clockAt(update.checkedAt.at, now)}${freshness(update.checkedAt, now, UPDATE_LIMIT_MS) === 'old' ? ', old' : ''}`;
  let operations = snapshot.operations;
  let limit = full ? FULL_TEXT_LIMIT : PROMPT_TEXT_LIMIT;
  let totals = [
    `Runtime snapshot at ${clockAt(snapshot.takenAt, now)}, ${scopeText}. Values sampled over ${SAMPLE_LIMIT_MS / 1000} s ago are old; the update check is old after ${UPDATE_LIMIT_MS / 3_600_000} h. Unknown means not measured, never zero.`,
    `- Processor: load ratio per CPU ${readingText(snapshot.cpu.loadRatio, now, { ...sample, format: value => value.toFixed(2) })}`,
    `- Memory: available ${readingText(snapshot.memory.availableMb, now, { ...sample, format: value => amount(value, 'MB') })} of ${readingText(snapshot.memory.totalMb, now, { limitMs: Infinity, format: value => amount(value, 'MB') })}; Swap: used ${readingText(snapshot.swap.usedMb, now, { ...sample, format: value => amount(value, 'MB') })} of ${readingText(snapshot.swap.totalMb, now, { limitMs: Infinity, format: value => amount(value, 'MB') })}`,
    `- Disk: free ${readingText(snapshot.disk.freeMb, now, { ...sample, format: value => amount(value, 'MB') })}`,
    `- Agents running: ${readingText(snapshot.agents.running, now, { ...sample, format: String })} on this computer${otherAgents}`,
    `- Queue waiting for an agent slot: ${readingText(snapshot.queue.waiting, now, { ...sample, format: String })}`,
    pausedCountLine(snapshot.pausedRuns, now),
    ...(snapshot.stoppedCards.count.value === 0 ? [] : [`- Stopped cards, which nothing continues: ${readingText(snapshot.stoppedCards.count, now, { ...sample, format: String })}${snapshot.stoppedCards.otherProjects ? `, ${snapshot.stoppedCards.otherProjects} not in this project` : ''}`]),
    `- Operations registered with Agent Pool: tests ${readingText(operations.tests.running, now, { ...sample, format: value => `${value} running` })}, ${readingText(operations.tests.queued, now, { ...sample, format: value => `${value} queued` })}; builds ${readingText(operations.builds.running, now, { ...sample, format: value => `${value} running` })}, ${readingText(operations.builds.queued, now, { ...sample, format: value => `${value} queued` })}; servers ${readingText(operations.servers.running, now, { ...sample, format: value => `${value} running` })}${operations.otherProjects ? `, ${operations.otherProjects} not in this project` : ''}`,
    `- Browsers: ${readingText(snapshot.browsers.totals.running, now, { ...sample, format: value => `${value} running` })}, ${readingText(snapshot.browsers.totals.leftOver, now, { ...sample, format: value => `${value} left over from finished runs` })}${otherBrowsers}`,
    `- Not attributed browsers: ${readingText(snapshot.browsers.notAttributed, now, { ...sample, format: String })}${unattributedText ? `; ${unattributedText}${unattributedMore > 0 ? ` (+${unattributedMore} more)` : ''}` : (snapshot.scope.kind === 'main' ? '' : ' (pids listed for the Workspace Coordinator only)')}`,
    `- App: version ${readingText(snapshot.app.version, now, { limitMs: Infinity, format: nameText })}, commit ${readingText(snapshot.app.commit, now, { limitMs: Infinity, format: nameText })}; update state ${readingText(update.state, now, { limitMs: UPDATE_LIMIT_MS, format: String })}, checked ${checked}`,
    `- Backend process: heap in use ${readingText(snapshot.backend.heapUsed, now, { ...sample, format: value => amount(value, 'MB') })} of limit ${readingText(snapshot.backend.heapLimit, now, { limitMs: Infinity, format: value => amount(value, 'MB') })}; whole process including the sampler worker ${readingText(snapshot.backend.rss, now, { ...sample, format: value => amount(value, 'MB') })}; chat writes waiting ${readingText(snapshot.backend.chatWritesWaiting, now, { ...sample, format: String })}`,
    `- Sampler: last reading ${readingText(snapshot.sampler.durationMs, now, { ...sample, format: value => `took ${Math.round(value)} ms in the worker` })}, joined in ${readingText(snapshot.sampler.joinMs, now, { ...sample, format: value => `${Math.round(value)} ms on the app thread` })}${snapshot.sampler.failure ? `; failure now: ${snapshot.sampler.failure}` : ''}`,
  ];
  let shown = linesWithin(lists, limit - totals.join('\n').length - NOTE_ROOM);
  let left = lists.length - shown.length;
  return [
    ...totals,
    ...shown,
    `Lists give no permission to stop anything; a process not attributed is never safe to stop by this view.${hidden > 0 ? ` +${hidden} more, see get_orchestrator_status.` : ''}${left > 0 ? ` Shortened to ${limit} characters: ${left} item lines left out.` : ''}`,
  ].join('\n');
}
