import { RUNTIME_CHANNEL, runtimeResultOf } from '../orchestration/runtime-signals.js';
import { MAIN_RIGHTS_STATE_PATH } from './right-record.js';
import { MAIN_RIGHT } from './rights.js';

const ENDS_THE_BACKEND = new Set([MAIN_RIGHT.RESTART, MAIN_RIGHT.UPDATE]);

/**
 * The restarts and updates a card's turns started, as far as its latest turn cannot know their end. The card that waits
 * is the one of the run: the card a right names as its target can be another one, such as the release card of an update.
 * @param {any} sg state graph
 * @param {object[]} runs of the card, oldest first
 * @returns {{pending: boolean, results: object[], delivered: Set<string>}} outcomes and receipts for this card
 */
export function startedChanges(sg, runs) {
  let started = runs.filter(run => run.taskIds?.length);
  let delivered = new Set(started.flatMap(run => run.runtimeResultIds ?? []));
  // Older turns recorded only their start time. New turns can receive a result
  // between admission and preparation, even when both use the same clock tick.
  let boundary = started.findLast(run => !Array.isArray(run.runtimeResultIds))?.startedAt;
  let tasks = new Set(started.flatMap(run => run.taskIds));
  let own = tasks.size ? Object.values(sg.get(MAIN_RIGHTS_STATE_PATH) ?? {})
    .filter(record => record.action === 'apply' && ENDS_THE_BACKEND.has(record.right) && tasks.has(record.taskId)) : [];
  return {
    delivered,
    pending: own.some(record => record.pending),
    results: own.map(record => runtimeResultOf(sg, record.id))
      .filter(result => result && !delivered.has(result.journalId) && (boundary == null || result.at > boundary)),
  };
}

/**
 * The previous backend died during this exact request. A normal deadline or withdrawal
 * cannot supply new evidence about a later crash of the task.
 * @param {object} sg state graph
 * @param {object} run interrupted MAIN turn with a single task
 * @returns {boolean} whether its own interrupted change is awaiting delivery
 */
export function hasInterruptedChange(sg, run) {
  let drainId = run.suspension?.drainId;
  if (!drainId || sg.get(`runtimeContinuity/drains/${drainId}`)) return false;
  let { pending, results } = startedChanges(sg, [run]);
  return !pending && results.some(result => result.interruptedDrainId === drainId
    && ((result.applied?.right === MAIN_RIGHT.UPDATE && result.channel === RUNTIME_CHANNEL.HANDOVER && result.outcome === 'cancelled')
      || (result.applied?.right === MAIN_RIGHT.RESTART && result.channel === RUNTIME_CHANNEL.RESTART && result.outcome === 'failed')));
}
