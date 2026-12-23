import { COMMIT_ID_COLUMN, TASK_NUMBER_COLUMN, formatClaim, newClaimToken } from './tracker-rows.js';

/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */
/** @typedef {import('./tracker-rows.js').TrackerFieldMap} TrackerFieldMap */

/**
 * @param {TrackerTask} task
 * @param {TrackerFieldMap} fields
 * @param {string[]} [guardFields]
 * @returns {Record<string, string>}
 */
export function rowGuard(task, fields, guardFields = []) {
  let names = [
    fields.id, fields.claim, fields.assignee, fields.status, fields.title, fields.description,
    fields.session, fields.notification, fields.output, ...guardFields,
  ];
  let commitField = fields.commitId ?? COMMIT_ID_COLUMN;
  if (commitField && Object.hasOwn(task.fields, commitField)) names.push(commitField);
  return Object.fromEntries(names.filter(Boolean).map(name => [name, task.fields[name] ?? '']));
}

/**
 * @param {import('./tracker-queue.js').TrackerQueueOptions} options
 * @returns {string[]}
 */
export function ownerFields({ inputFields = [], cardFields = {}, contextFields = [] }) {
  return [...new Set([
    ...inputFields, ...contextFields, ...Object.values(cardFields),
    cardFields.taskNumber ?? TASK_NUMBER_COLUMN, cardFields.resourceGroup ?? 'Resource Group',
  ])];
}

/**
 * @param {TrackerTask[]} tasks
 * @param {{taskId: string, token: string}} entry
 * @returns {TrackerTask|undefined}
 */
export function claimedRow(tasks, entry) {
  return tasks.find(task => task.taskId === entry.taskId && task.claim?.token === entry.token);
}

/**
 * The claim write. With `compareAndSet` a claim is one conditional write. Otherwise it follows Fischer's timed
 * mutual exclusion: the claim must be written within `maxWriteLagMs` of reading the free row, then after
 * `settleMs` (> maxWriteLagMs) the row is re-read and the claim is won only if it still holds this claim's
 * token. A claim whose write took longer than `maxWriteLagMs` is not trusted and is withdrawn.
 * @param {object} context
 * @param {import('./task-sources.js').TrackerTaskSource} context.source
 * @param {TrackerFieldMap} context.fields
 * @param {string[]} context.guardFields
 * @param {string} context.owner
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {number} context.leaseTtlMs
 * @param {number} context.settleMs
 * @param {number} context.maxWriteLagMs
 * @param {() => number} context.now
 * @param {(ms: number) => Promise<void>} context.sleep
 * @param {() => Promise<{ observedAt: number, tasks: TrackerTask[] }>} context.readTasks
 * @param {ReturnType<typeof import('./tracker-checked-writes.js').createCheckedWrites>} context.checked
 * @returns {(task: TrackerTask, observedAt: number, token?: string, onTimelyWrite?: () => void) =>
 *   Promise<{ outcome: string, task?: TrackerTask|null }>}
 */
export function createClaimWriter(context) {
  let { source, fields, guardFields, owner, journal, leaseTtlMs, settleMs, maxWriteLagMs } = context;
  let { now, sleep, readTasks, checked } = context;

  /**
   * @param {TrackerTask} task
   * @param {number} observedAt
   * @param {string} [token] the token the queue journaled as its claim intent before this write
   * @param {() => void} [onTimelyWrite] called before the settle time once the write is known to be in time
   */
  async function writeClaim(task, observedAt, token = newClaimToken(), onTimelyWrite = () => {}) {
    let claim = {
      owner,
      token,
      expiresAt: now() + leaseTtlMs,
    };
    let patch = {
      [fields.claim]: formatClaim(claim),
    };
    if (!task.hasExplicitId) patch[fields.id] = task.taskId;
    let expected = rowGuard(task, fields, guardFields);
    if (source.compareAndSet) {
      let won = await source.compareAndSet(task.rowKey, expected, patch);
      return {
        outcome: won ? 'won' : 'lost',
        task: won ? { ...task, claim, hasExplicitId: true, fields: { ...task.fields, ...patch } } : null,
      };
    }
    if (now() - observedAt > maxWriteLagMs) return { outcome: 'slow_read' };
    try {
      await checked.write(task, patch, expected);
      if (now() - observedAt <= maxWriteLagMs) onTimelyWrite();
    } catch (error) {
      if (error.code === 'row_changed') return { outcome: 'lost' };
      // The read after the settle time shows whether the claim is there.
      if (error.code !== 'write_unconfirmed') throw error;
    }
    let writeLag = now() - observedAt;
    await sleep(settleMs);
    let { tasks } = await readTasks();
    let open = journal.openWrite(task.taskId);
    if (open) await checked.settle(open, tasks);
    let fresh = claimedRow(tasks, { taskId: task.taskId, token });
    if (fresh?.claim?.owner !== owner) return { outcome: 'lost' };
    if (writeLag > maxWriteLagMs) {
      await checked.write(fresh, {
        [fields.claim]: '',
      }, rowGuard(fresh, fields, guardFields), { repeat: true });
      return { outcome: 'uncertain' };
    }
    return { outcome: 'won', task: fresh };
  }

  return writeClaim;
}
