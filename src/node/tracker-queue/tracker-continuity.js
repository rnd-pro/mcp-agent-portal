// What keeps tracker intake single across restarts and handovers: the generation fence on every row write,
// the claim intent journaled before the claim write (a restart inside the settle window finds its own claim
// instead of waiting out the lease), and the statuses that never start work.
import crypto from 'node:crypto';

import { claimedRow, rowGuard } from './tracker-claim.js';
import { newClaimToken } from './tracker-rows.js';

/** A row in this status is never taken and pauses the task it holds; configuration cannot make it eligible. */
export const PAUSED_STATUS = 'paused';

/** Statuses a queue never takes unless its configuration names its own list (Paused is always skipped). */
export const DEFAULT_SKIP_STATUSES = Object.freeze([
  'done',
  'draft',
  'rejected',
  PAUSED_STATUS,
]);

/**
 * @typedef {object} RuntimeFence
 * @property {() => boolean} isCurrent
 * @property {(action: string) => void} assertCurrent throws GenerationFencedError once a newer generation owns the state
 */

/**
 * The task source as one runtime generation may write it: every row write is refused once a newer generation
 * owns the state, so a late write of the old generation never lands beside the new one's.
 * @param {import('./task-sources.js').TrackerTaskSource} source
 * @param {RuntimeFence|null|undefined} fence
 * @returns {import('./task-sources.js').TrackerTaskSource}
 */
export function fencedSource(source, fence) {
  if (!fence) return source;
  return {
    ...source,
    async updateRow(rowKey, patch, guard, identity) {
      fence.assertCurrent('write a tracker row');
      return source.updateRow(rowKey, patch, guard, identity);
    },
    ...(source.appendRow ? {
      async appendRow(patch, idField) {
        fence.assertCurrent('add a tracker row');
        return source.appendRow(patch, idField);
      },
    } : {}),
    ...(source.compareAndSet ? {
      async compareAndSet(rowKey, expected, patch) {
        fence.assertCurrent('write a tracker row');
        return source.compareAndSet(rowKey, expected, patch);
      },
    } : {}),
  };
}

/**
 * @param {import('./tracker-queue.js').TrackerDispatcher} dispatcher
 * @param {RuntimeFence|null} fence
 * @returns {import('./tracker-queue.js').TrackerDispatcher}
 */
export function fencedDispatcher(dispatcher, fence) {
  if (!fence) return dispatcher;
  return {
    start(task) {
      fence.assertCurrent('start a tracker task');
      return dispatcher.start(task);
    },
    status: sessionId => dispatcher.status(sessionId),
    ...(dispatcher.locate ? { locate: (task, sessionId) => dispatcher.locate(task, sessionId) } : {}),
    ...(dispatcher.rests ? { rests: sessionId => dispatcher.rests(sessionId) } : {}),
    ...(dispatcher.applyEvent ? {
      applyEvent(sessionId, task, event) {
        fence.assertCurrent('apply a tracker event');
        return dispatcher.applyEvent(sessionId, task, event);
      },
    } : {}),
    ...(dispatcher.delivered ? {
      delivered(delivery) {
        fence.assertCurrent('record tracker delivery');
        return dispatcher.delivered(delivery);
      },
    } : {}),
  };
}

/**
 * A sheet may display dates and progress in different formats. Compare the ownership and content
 * fields exactly, including whitespace inside a result.
 * @param {import('./tracker-rows.js').TrackerTask} task
 * @param {import('./tracker-rows.js').TrackerFieldMap} fields
 * @param {string[]} guardFields
 * @param {object} [patch]
 * @returns {string}
 */
export function rowReceipt(task, fields, guardFields, patch = {}) {
  let projected = { ...task, fields: { ...task.fields, ...patch } };
  let values = rowGuard(projected, fields, guardFields);
  let entries = Object.keys(values).sort().map(name => [name, values[name]]);
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

/**
 * The claim a journaled intent left on the row, when the row still holds this installation's token: the claim
 * write landed before a restart. It is adopted once it has stood for the settle time since the intent, the
 * same proof the claim-and-verify path waits for; before that the caller waits out the rest.
 * @param {object} options
 * @param {import('./queue-journal.js').JournalEntry} options.intent
 * @param {() => Promise<{tasks: import('./tracker-rows.js').TrackerTask[]}>} options.readTasks
 * @param {string} options.owner
 * @param {number} options.settleMs
 * @param {() => number} options.now
 * @param {(ms: number) => Promise<void>} options.sleep
 * @returns {Promise<import('./tracker-rows.js').TrackerTask|null>} the row holding the claim, or null
 */
export async function adoptClaimIntent({ intent, readTasks, owner, settleMs, now, sleep }) {
  let holds = task => task?.claim?.token === intent.token && task.claim.owner === owner;
  let { tasks } = await readTasks();
  let fresh = claimedRow(tasks, intent);
  if (!holds(fresh)) return null;
  let remaining = intent.updatedAt + settleMs - now();
  if (remaining <= 0) return fresh;
  await sleep(remaining);
  ({ tasks } = await readTasks());
  fresh = claimedRow(tasks, intent);
  return holds(fresh) ? fresh : null;
}

/**
 * The claim intents of a queue and its answer to a lost claim.
 * @param {object} context
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {import('./tracker-queue.js').TrackerDispatcher} context.dispatcher
 * @param {number} context.leaseTtlMs
 * @param {() => number} context.now
 * @returns {{
 *   journalIntent: (task: import('./tracker-rows.js').TrackerTask, entry?: import('./queue-journal.js').JournalEntry) => import('./queue-journal.js').JournalEntry,
 *   restoreIntent: (intent: import('./queue-journal.js').JournalEntry) => void,
 *   yieldToClaimHolder: (entry: import('./queue-journal.js').JournalEntry, task: import('./tracker-rows.js').TrackerTask) => Promise<void>
 * }}
 */
export function createClaimIntents({ journal, dispatcher, leaseTtlMs, now }) {
  /**
   * Journal a claim before writing it to the row.
   * @param {import('./tracker-rows.js').TrackerTask} task
   * @param {import('./queue-journal.js').JournalEntry|undefined} entry the entry the claim replaces (a released task)
   * @returns {import('./queue-journal.js').JournalEntry}
   */
  function journalIntent(task, entry) {
    /** @type {import('./queue-journal.js').JournalEntry} */
    let intent = {
      taskId: task.taskId,
      rowKey: task.rowKey,
      token: newClaimToken(),
      state: 'claiming',
      previous: {
        entry: entry ?? null,
      },
      expiresAt: now() + leaseTtlMs,
      updatedAt: now(),
    };
    journal.put(intent);
    return intent;
  }

  /**
   * A claim intent that did not become a claim: the journal holds what it held before.
   * @param {import('./queue-journal.js').JournalEntry} intent
   */
  function restoreIntent(intent) {
    if (intent.previous?.entry) journal.put(intent.previous.entry);
    else journal.forget(intent.taskId);
  }

  /**
   * Another owner holds a live claim on a task this installation still runs (its lease ran out while this
   * backend was down or stalled): the run here stops, as on a reassignment, so the task is worked once.
   * @param {import('./queue-journal.js').JournalEntry} entry
   * @param {import('./tracker-rows.js').TrackerTask} task
   */
  async function yieldToClaimHolder(entry, task) {
    let event = {
      kind: /** @type {'reassignment'} */ ('reassignment'),
      key: `${entry.taskId}:claim_lost:${task.claim?.token ?? ''}`,
      revision: entry.revision ?? 1,
      assignee: task.claim?.owner ?? '',
    };
    if (entry.sessionId && dispatcher.applyEvent && !entry.handled?.includes(event.key)) {
      await dispatcher.applyEvent(entry.sessionId, task, event);
    }
    journal.put({
      ...entry,
      state: 'released',
      reason: `claim_lost: ${task.claim?.owner ?? 'another owner'} holds the claim`,
      handled: [...(entry.handled ?? []), event.key].slice(-50),
      updatedAt: now(),
    });
  }

  return {
    journalIntent,
    restoreIntent,
    yieldToClaimHolder,
  };
}
