// Process attribution by identity: a process belongs to a run only while its PID, start time and name match the
// identity recorded for it. While a run lives, its process tree is recorded; a detached browser that outlives the
// run is then still known as left over from that run, because its parent can no longer lead to it.
import {
  identityOf,
  identityState,
  START_TOLERANCE_MS,
  treeMembers,
} from '../../../packages/agent-pool-mcp/src/operations/process-identity.js';

export const BROWSER_NAME = /^(Google Chrome( for Testing)?|Chromium|chromium|Chrome|Brave Browser|Microsoft Edge|firefox|Firefox)$/;
const MAX_RECORDS = 200;

/**
 * State of a recorded root process by PID and start time only. A root's program name changes when a launcher execs
 * the real program (the same process, the same PID and start time), so the name is not part of a root's identity.
 * @param {{pid: number, startedAt: number}|null} identity
 * @param {{rows: Map<number, {startedAt: number}>}} table
 * @returns {'alive'|'gone'|'reused'|'unknown'}
 */
export function rootState(identity, table) {
  if (!identity || !Number.isInteger(identity.pid) || !Number.isFinite(identity.startedAt)) return 'unknown';
  let row = table.rows.get(identity.pid);
  if (!row) return 'gone';
  if (Math.abs(row.startedAt - identity.startedAt) > START_TOLERANCE_MS) return 'reused';
  return 'alive';
}

/**
 * @typedef {object} RunOwner
 * @property {string} key the run's admission or task key
 * @property {string|null} projectId
 * @property {string|null} taskId
 * @property {string|null} cardId
 * @property {string|null} agent
 */

/**
 * @typedef {object} OwnedRun
 * @property {RunOwner} owner
 * @property {{pid: number, startedAt: number, name: string}} identity the run's root process
 */

/**
 * @typedef {object} ProcessRecord
 * @property {number} pid
 * @property {number} startedAt
 * @property {string} name
 * @property {RunOwner} owner
 */

/**
 * A browser root is a browser process whose parent is not a browser; helpers are never counted.
 * @param {{name: string, ppid: number}} row
 * @param {{rows: Map<number, {name: string}>}} table
 * @returns {boolean}
 */
export function isBrowserRoot(row, table) {
  if (!BROWSER_NAME.test(row.name)) return false;
  let parent = table.rows.get(row.ppid);
  return !(parent && BROWSER_NAME.test(parent.name));
}

/**
 * @param {ProcessRecord} record
 * @param {ProcessRecord} other
 * @returns {boolean}
 */
function sameProcess(record, other) {
  return record.pid === other.pid && record.startedAt === other.startedAt;
}

/**
 * The owner of a live process: the nearest live run whose root is the process or one of its ancestors; a run tree that
 * holds the process, found through the process group, is the fallback. A process that is gone or reused has no owner.
 * @param {{pid: number, startedAt: number, name: string}} identity
 * @param {{rows: Map<number, object>}} table
 * @param {OwnedRun[]} runs runs whose root process is running now
 * @returns {RunOwner|null}
 */
export function runOwnerOfProcess(identity, table, runs) {
  if (rootState(identity, table) !== 'alive') return null;
  runs = runs.filter(run => rootState(run.identity, table) === 'alive');
  let byRoot = new Map(runs.map(run => [run.identity.pid, run]));
  let seen = new Set();
  let current = identity.pid;
  while (current && !seen.has(current)) {
    seen.add(current);
    let run = byRoot.get(current);
    if (run) return run.owner;
    current = table.rows.get(current)?.ppid;
  }
  for (let run of runs) {
    let root = table.rows.get(run.identity.pid);
    if (!root) continue;
    let members = treeMembers({
      rootPid: root.pid,
      pgid: root.pgid,
      startedAt: root.startedAt,
      name: root.name,
    }, table);
    if (members.some(row => row.pid === identity.pid)) return run.owner;
  }
  return null;
}

/**
 * Attribute the browsers of one sample. Records of processes that are gone or reused are pruned; live runs record the
 * browser roots of their trees; a root whose PID is itself a run's root belongs to that run (the nearest root wins).
 * @param {object} input
 * @param {{rows: Map<number, object>, readAt: number}} input.table
 * @param {OwnedRun[]} input.runs runs whose root process is running now
 * @param {ProcessRecord[]} input.records records kept from earlier samples
 * @param {Set<string>} [input.unknownKeys] keys of runs still marked running without a usable identity; their browsers are unknown, never left over
 * @returns {{records: ProcessRecord[], items: Array<{pid: number, startedAt: number, state: 'running'|'left_over', owner: RunOwner}>, unattributed: Array<{pid: number, startedAt: number, name: string}>}}
 *
 * Known limit: a browser whose run both started and ended between two 60-second checks was never recorded; it is listed
 * as not attributed and is never guessed to belong to a run.
 */
export function attributeBrowsers({ table, runs, records, unknownKeys = new Set() }) {
  let liveKeys = new Set(runs.map(run => run.owner.key));
  let rootPids = new Set(runs.map(run => run.identity.pid));
  let kept = records.filter(record => identityState(record, table) === 'alive');
  for (let run of runs) {
    if (rootState(run.identity, table) !== 'alive') continue;
    let root = table.rows.get(run.identity.pid);
    let members = treeMembers({
      rootPid: root.pid,
      pgid: root.pgid,
      startedAt: root.startedAt,
      name: root.name,
    }, table);
    for (let row of members) {
      if (row.pid !== root.pid && rootPids.has(row.pid)) continue;
      if (!isBrowserRoot(row, table)) continue;
      let identity = identityOf(row);
      let existing = kept.find(record => sameProcess(record, identity));
      if (existing) existing.owner = run.owner;
      else kept.push({ ...identity, owner: run.owner });
    }
  }
  let capped = kept.slice(-MAX_RECORDS);
  let items = capped.map(record => ({
    pid: record.pid,
    startedAt: record.startedAt,
    state: unknownKeys.has(record.owner.key) ? 'unknown' : liveKeys.has(record.owner.key) ? 'running' : 'left_over',
    owner: record.owner,
  }));
  let unattributed = [...table.rows.values()]
    .filter(row => isBrowserRoot(row, table))
    .filter(row => !capped.some(record => sameProcess(record, identityOf(row))))
    .map(row => ({ pid: row.pid, startedAt: row.startedAt, name: row.name }));
  return {
    records: capped,
    items,
    unattributed,
  };
}
