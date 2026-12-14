import { findTask, formatClaim, newClaimToken } from './tracker-rows.js';

/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */
/** @typedef {import('./tracker-rows.js').TrackerFieldMap} TrackerFieldMap */

/**
 * What the row must still hold for a write to land: its id once it has one (a won claim wrote it), otherwise
 * its empty id and unchanged title.
 * @param {TrackerTask} task
 * @param {TrackerFieldMap} fields
 * @param {boolean} [claimed] whether this installation's claim (and so the row's id) is on the row
 * @returns {Record<string, string>}
 */
export function rowGuard(task, fields, claimed = true) {
  if (task.hasExplicitId) {
    return {
      [fields.id]: task.fields[fields.id] ?? '',
    };
  }
  if (claimed) {
    return {
      [fields.id]: task.taskId,
    };
  }
  return {
    [fields.id]: '',
    [fields.title]: task.fields[fields.title] ?? '',
  };
}

/**
 * The claim write. With `compareAndSet` a claim is one conditional write. Otherwise it follows Fischer's timed
 * mutual exclusion: the claim must be written within `maxWriteLagMs` of reading the free row, then after
 * `settleMs` (> maxWriteLagMs) the row is re-read and the claim is won only if it still holds this claim's
 * token. A claim whose write took longer than `maxWriteLagMs` is not trusted and is withdrawn.
 * @param {object} context
 * @param {import('./task-sources.js').TrackerTaskSource} context.source
 * @param {TrackerFieldMap} context.fields
 * @param {string} context.owner
 * @param {number} context.leaseTtlMs
 * @param {number} context.settleMs
 * @param {number} context.maxWriteLagMs
 * @param {() => number} context.now
 * @param {(ms: number) => Promise<void>} context.sleep
 * @param {() => Promise<{ observedAt: number, tasks: TrackerTask[] }>} context.readTasks
 */
export function createClaimWriter(context) {
  let { source, fields, owner, leaseTtlMs, settleMs, maxWriteLagMs, now, sleep, readTasks } = context;

  /**
   * @param {TrackerTask} task
   * @param {number} observedAt
   * @param {string} [token] the token the queue journaled as its claim intent before this write
   */
  async function writeClaim(task, observedAt, token = newClaimToken()) {
    let claim = {
      owner,
      token,
      expiresAt: now() + leaseTtlMs,
    };
    let patch = {
      [fields.claim]: formatClaim(claim),
    };
    if (!task.hasExplicitId) patch[fields.id] = task.taskId;
    if (source.compareAndSet) {
      let expected = {
        [fields.claim]: task.fields[fields.claim] ?? '',
        [fields.id]: task.fields[fields.id] ?? '',
      };
      let won = await source.compareAndSet(task.rowKey, expected, patch);
      return {
        outcome: won ? 'won' : 'lost',
        claim,
      };
    }
    if (now() - observedAt > maxWriteLagMs) {
      return {
        outcome: 'slow_read',
        claim,
      };
    }
    try {
      await source.updateRow(task.rowKey, patch, rowGuard(task, fields, false));
    } catch (error) {
      if (error.code !== 'row_changed') throw error;
      return {
        outcome: 'lost',
        claim,
      };
    }
    let writeLag = now() - observedAt;
    await sleep(settleMs);
    let { tasks } = await readTasks();
    let fresh = findTask(tasks, task.taskId, task.rowKey);
    if (fresh?.claim?.token !== claim.token) {
      return {
        outcome: 'lost',
        claim,
      };
    }
    if (writeLag > maxWriteLagMs) {
      await source.updateRow(fresh.rowKey, {
        [fields.claim]: '',
      }, rowGuard(fresh, fields));
      return {
        outcome: 'uncertain',
        claim,
      };
    }
    return {
      outcome: 'won',
      claim,
    };
  }

  return writeClaim;
}
