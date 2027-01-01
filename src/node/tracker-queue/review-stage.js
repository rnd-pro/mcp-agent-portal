// The end of the work and the owner's acceptance are separate. A configured end status that is not an accepted
// done status waits for the owner's review: the row says so, and Done follows when the owner accepts, or at once when the
// board's records end the task without a separate acceptance (orchestration/owner-acceptance.js).
import { DEFAULT_STATUS_EVENTS } from './input-revision.js';
import { DONE_STAGE, REVIEW_WAIT_STAGE } from './owner-stage.js';

const ACCEPTED_ENDING = /(?<=^Board [^\n]*, )no separate acceptance required: "[^"\n]*"/;
const HINT_LINE = /^New input was seen after this work finished\. If it asks for more work, set the status to "[^"\n]*"; otherwise nothing is needed\.$/;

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
 * @param {{ done?: string[] }} [statusEvents] configured done statuses of the installation
 * @returns {string|null} the status for a result that needs no separate acceptance, as the installation spells it; null
 *   when no status accepts a result there
 */
export function acceptedStatusOf(statusEvents = {}) {
  return (statusEvents.done ?? [DONE_STAGE]).find(status => status.trim()) ?? null;
}

/**
 * How the result text of a row says whether the task still waits for its owner.
 * @param {string|null} waiver the sentence of the owner that needs no acceptance
 * @param {string|null} [reason] what keeps the review although the owner wrote such a sentence
 * @returns {string}
 */
export function endingOf(waiver, reason = null) {
  return waiver && !reason ? `no separate acceptance required: "${waiver}"`
    : `open until the owner accepts it${reason ? ` (${reason})` : ''}`;
}

/**
 * @param {string} output a result text
 * @param {string|null} reason
 * @returns {string} the same text for a row that waits for the owner after all
 */
export function withReviewEnding(output, reason) {
  return output.replace(ACCEPTED_ENDING, () => endingOf(null, reason));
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

/**
 * The line of a finished row whose input changed after the finish (late-input.js).
 * @param {string} startStatus the status that continues the task
 * @returns {string}
 */
export function lateInputHint(startStatus) {
  return `New input was seen after this work finished. If it asks for more work, set the status to "${startStatus}"; otherwise nothing is needed.`;
}

/**
 * @param {string} text a notification
 * @returns {string} the same text without the hint line
 */
export function withoutLateInputHint(text) {
  return text.split('\n').filter(line => !HINT_LINE.test(line)).join('\n');
}

/**
 * @param {Record<string, string>} rowFields
 * @param {string} field the notification field
 * @returns {Record<string, string>} the patch that takes the hint line off the row, empty without one
 */
export function lateInputHintRemoval(rowFields, field) {
  let text = String(rowFields[field] ?? '');
  let own = withoutLateInputHint(text);
  return own === text ? {} : {
    [field]: own,
  };
}
