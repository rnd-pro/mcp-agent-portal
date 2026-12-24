/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */
/** @typedef {import('./queue-journal.js').JournalEntry} JournalEntry */

export const CLAIMED_STAGE = 'Claimed';
export const PAUSED_STAGE = 'Paused by owner';
export const DONE_STAGE = 'Done';
export const RELEASED_STAGE = 'Released';
export const CANCELLED_STAGE = 'Cancelled';
export const REVIEW_WAIT_STAGE = 'Waiting for owner review';

const QUEUE_STAGES = new Set([
  CLAIMED_STAGE,
  PAUSED_STAGE,
  DONE_STAGE,
  RELEASED_STAGE,
  CANCELLED_STAGE,
  REVIEW_WAIT_STAGE,
]);
const QUEUE_STAGE_LINE = /^(?:Waiting|Failed): |: waiting for the orchestrator$/;

/**
 * The text the owner wrote in the stage column before this claim, read before the queue shows its progress there.
 * A text a queue wrote is never the owner's, so on a row that was started before only a text that differs from the
 * queue's counts.
 * @param {object} input
 * @param {TrackerTask} input.task the claimed row, before the start patch
 * @param {string} input.field the stage column; '' when it is not mapped
 * @param {JournalEntry|undefined} input.entry what the journal held before the claim
 * @param {boolean} input.started the row was started before
 * @param {boolean} input.foreignClaim the row held another claim before this one
 * @returns {{ownerStage?: string|null}} null: the owner stated none; empty: not known here
 */
export function ownerStageOf({ task, field, entry, started, foreignClaim }) {
  if (!field) return {};
  let text = String(task.fields[field] ?? '').trim();
  if (!text) return { ownerStage: null };
  let known = entry && entry.state !== 'done' && 'ownerStage' in entry ? { ownerStage: entry.ownerStage } : {};
  if (QUEUE_STAGES.has(text) || foreignClaim) return known;
  if (!entry && !started) return { ownerStage: text };
  if (!entry || text === entry.shown?.stage || QUEUE_STAGE_LINE.test(text)) return known;
  return { ownerStage: text };
}
