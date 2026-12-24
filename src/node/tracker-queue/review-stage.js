// The end of the work and the owner's acceptance are separate. A configured end status that is not an accepted
// done status waits for the owner's review: the row says so, and Done follows only when the owner accepts.
import { DEFAULT_STATUS_EVENTS } from './input-revision.js';
import { DONE_STAGE, REVIEW_WAIT_STAGE } from './owner-stage.js';

/**
 * @param {string|undefined} endStatus the status the queue writes at the end of the work
 * @param {{ done?: string[] }} [statusEvents] configured done statuses of the installation
 * @returns {boolean} true when the end status is not an accepted done status
 */
export function awaitsOwnerReview(endStatus, statusEvents = {}) {
  let status = String(endStatus ?? '').trim().toLowerCase();
  if (!status) return false;
  let accepted = (statusEvents.done ?? DEFAULT_STATUS_EVENTS.done).map(item => item.toLowerCase());
  return !accepted.includes(status);
}

/**
 * The review line first, the end's own note below it.
 * @param {string} review the review template
 * @param {string|undefined} note
 * @returns {string}
 */
export function withReviewLine(review, note) {
  return note ? `${review}\n${note}` : review;
}

/**
 * @param {boolean} awaits the result of awaitsOwnerReview
 * @returns {string} the stage the row shows at the end of the work
 */
export function endStageOf(awaits) {
  return awaits ? REVIEW_WAIT_STAGE : DONE_STAGE;
}
