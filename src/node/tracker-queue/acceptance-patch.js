// The row texts of an owner's acceptance: the stage and the notification the queue shows for the outcome. A row whose
// texts are not the queue's own review texts is the owner's and keeps them.
import { CANCELLED_STAGE, DONE_STAGE, REVIEW_WAIT_STAGE } from './owner-stage.js';
import { withoutLateInputHint } from './review-stage.js';
import { fillTemplate } from './tracker-rows.js';

const CANCEL_TEXT = 'Cancelled by the owner.';
const STAGE_OF = {
  done: DONE_STAGE,
  cancel: CANCELLED_STAGE,
};

/**
 * @param {string} status the row's status
 * @param {{ done: string[], cancel: string[] }} statusEvents
 * @returns {'done'|'cancel'|null}
 */
export function outcomeOf(status, statusEvents) {
  let key = String(status ?? '').toLowerCase();
  if (statusEvents.done.includes(key)) return 'done';
  if (statusEvents.cancel.includes(key)) return 'cancel';
  return null;
}

/**
 * @param {object} context
 * @param {{ stage: string, notification: string, claim: string }} context.fields
 * @param {Record<string, string>} context.notifications
 * @param {string} context.owner
 * @param {{ taskId: string, sessionId?: string }} context.entry the journal entry of the task
 * @param {'done'|'cancel'} context.outcome
 * @param {Record<string, string>} context.texts the row's texts
 * @returns {Record<string, string>} the cells to write; empty when the owner wrote them
 */
export function acceptancePatch({ fields, notifications, owner, entry, outcome, texts }) {
  return {
    ...stageOf(fields, outcome, texts),
    ...messageOf({ fields, notifications, owner, entry, outcome, texts }),
  };
}

function stageOf(fields, outcome, texts) {
  if (!fields.stage || texts[fields.stage] !== REVIEW_WAIT_STAGE) return {};
  return {
    [fields.stage]: STAGE_OF[outcome],
  };
}

function messageOf({ fields, notifications, owner, entry, outcome, texts }) {
  if (!fields.notification) return {};
  let text = withoutLateInputHint(String(texts[fields.notification] ?? ''));
  let review = notifications.review;
  if (!text.startsWith(review)) return {};
  let head = outcome === 'done'
    ? fillTemplate(notifications.done, {
      taskId: entry.taskId,
      owner,
      sessionId: entry.sessionId ?? '',
      reason: '',
    })
    : CANCEL_TEXT;
  return {
    [fields.notification]: head + text.slice(review.length),
  };
}
