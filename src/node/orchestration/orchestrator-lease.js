// The cross-process turn lease of a project orchestrator session: one lockfile per project key beside
// the Portal state, held from the dispatch of a turn until its run settles. The in-process check on
// running runs sees only this backend; the lease also keeps a second backend on the same projects from
// resuming the same Claude session at once. Independent workers and other projects never touch it.
import crypto from 'node:crypto';
import path from 'node:path';

import { readLockHolders } from '../../../packages/agent-pool-mcp/src/isolation/lock-file.js';
import { tryFileLock } from '../ops/file-lock.js';

const LEASE_SUFFIX = '.lease';
// Longer than the hardest run limit (Agent Pool's hardTimeoutMax): a live holder past it is stuck.
const DEFAULT_TTL_MS = 2 * 60 * 60_000;

/**
 * @typedef {object} LeaseHolder
 * @property {number} pid
 * @property {string} host
 * @property {number} acquiredAt
 * @property {string} instance the holding service instance
 * @property {string} runId the turn holding the lease
 * @property {string} key project orchestrator key
 */

/**
 * @param {object} options
 * @param {string} options.dir lease directory (beside the state snapshot)
 * @param {(runId: string) => boolean} options.isRunActive whether a run of this state still runs
 * @param {string} [options.instanceId] this service instance; a new one after every restart
 * @param {number} [options.ttlMs]
 */
export function createOrchestratorLeases({ dir, isRunActive, instanceId = crypto.randomBytes(6).toString('hex'), ttlMs = DEFAULT_TTL_MS }) {
  /** @type {Map<string, {runId: string, release: () => void}>} the leases this instance took, by project key */
  let taken = new Map();

  function leasePath(key) {
    return path.join(dir, `${key}${LEASE_SUFFIX}`);
  }

  /**
   * This instance's own lease comes first: another process may be trying to take it at this moment.
   * @param {string} key
   * @returns {LeaseHolder | null}
   */
  function holder(key) {
    let holders = /** @type {LeaseHolder[]} */ (readLockHolders(leasePath(key)));
    return holders.find(item => item.instance === instanceId) ?? holders[0] ?? null;
  }

  // A lease of this process whose turn no longer runs here is a leftover: a restarted service in the
  // same process, or a settled turn whose release did not happen yet. Another process's lease is
  // stale only when its pid is gone (file-lock) or the TTL passed.
  function isStale(info) {
    return info.pid === process.pid && !isRunActive(info.runId);
  }

  /**
   * Take the project's turn lease for a run. Re-entrant for the run holding it.
   * @param {string} key
   * @param {string} runId
   * @returns {{ok: true} | {ok: false, holder: LeaseHolder | null}}
   */
  function claim(key, runId) {
    let current = holder(key);
    if (current?.instance === instanceId && current.runId === runId && current.pid === process.pid) {
      return {
        ok: true,
      };
    }
    let release = tryFileLock(leasePath(key), {
      staleMs: ttlMs,
      info: {
        instance: instanceId,
        runId,
        key,
      },
      isStale,
    });
    if (release) {
      taken.get(key)?.release();
      taken.set(key, {
        runId,
        release,
      });
      return {
        ok: true,
      };
    }
    return {
      ok: false,
      holder: holder(key),
    };
  }

  /**
   * Release the lease when this run holds it.
   * @param {string} key
   * @param {string} runId
   * @returns {boolean} whether a lease was released
   */
  function release(key, runId) {
    let lease = taken.get(key);
    if (lease?.runId !== runId) return false;
    let current = holder(key);
    lease.release();
    taken.delete(key);
    return current?.instance === instanceId && current.runId === runId;
  }

  /**
   * Release every lease this instance holds for a turn that no longer runs.
   * @returns {string[]} released project keys
   */
  function releaseSettled() {
    return [...taken].filter(([key, { runId }]) => !isRunActive(runId) && release(key, runId)).map(([key]) => key);
  }

  return {
    instanceId,
    claim,
    release,
    releaseSettled,
    holder,
  };
}
