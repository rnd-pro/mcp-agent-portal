// The row state rule: a task row whose status, stage and message disagree. It judges only the statuses the queue writes
// itself (accepted, end of work, claimed). Paused, waiting and owner-set statuses are never judged, so those rows raise
// nothing. The rule reads a row and never writes it.
import { DEFAULT_STATUS_EVENTS } from './input-revision.js';
import { CANCELLED_STAGE, CLAIMED_STAGE, DONE_STAGE, REVIEW_WAIT_STAGE } from './owner-stage.js';

// The done text of rows delivered before the template was configurable.
const OLD_DONE_PREFIX = 'Done by ';

/**
 * @typedef {object} StateRules
 * @property {string} stage the stage column ('' when not mapped)
 * @property {string} message the notification column ('' when not mapped)
 * @property {string[]} doneStatuses accepted and cancelled statuses, lower case
 * @property {string} endStatus the status written at the end of the work, lower case ('' when none)
 * @property {string} claimedStatus the status written when a task is claimed, lower case
 * @property {string[]} doneMessages notification prefixes of an accepted row: the configured one and the old default
 * @property {string} reviewMessage the notification prefix of a row waiting for review; '' matches nothing
 */

/**
 * @param {object} options
 * @param {{ stage?: string, notification?: string, status: string }} options.fields mapped field names
 * @param {Record<string, string>} options.donePatch the end-of-work patch
 * @param {Record<string, string>} options.claimedPatch the claim patch
 * @param {{ done?: string[], cancel?: string[] }} [options.statusEvents]
 * @param {{ done?: string, review?: string }} [options.notifications] the configured templates
 * @returns {StateRules}
 */
export function stateRulesOf({ fields, donePatch, claimedPatch, statusEvents = {}, notifications = {} }) {
  return {
    stage: fields.stage ?? '',
    message: fields.notification ?? '',
    doneStatuses: [...(statusEvents.done ?? DEFAULT_STATUS_EVENTS.done), ...(statusEvents.cancel ?? DEFAULT_STATUS_EVENTS.cancel)].map(lowerTrim),
    endStatus: lowerTrim(donePatch[fields.status]),
    claimedStatus: lowerTrim(claimedPatch[fields.status]),
    doneMessages: [...new Set([OLD_DONE_PREFIX, prefixOf(notifications.done)])].filter(Boolean),
    reviewMessage: prefixOf(notifications.review),
  };
}

// The text of a template before its first placeholder, without the space that separates it from the placeholder.
function prefixOf(template) {
  return String(template ?? '').split('{')[0].trimEnd();
}

function lowerTrim(value) {
  return String(value ?? '').trim().toLowerCase();
}

// The class of the status: which of the queue's own states the row claims to be in, or null when nothing is judged.
function statusClassOf(status, rules) {
  if (rules.doneStatuses.includes(status)) return 'done';
  if (status && status === rules.endStatus) return 'end';
  if (status && status === rules.claimedStatus) return 'claimed';
  return null;
}

function stageClassOf(stage) {
  if (stage === DONE_STAGE || stage === CANCELLED_STAGE) return 'finished';
  if (stage === REVIEW_WAIT_STAGE) return 'review';
  if (stage === CLAIMED_STAGE) return 'claimed';
  return stage ? 'other' : 'none';
}

function messageClassOf(message, rules) {
  if (rules.doneMessages.some(prefix => message.startsWith(prefix))) return 'done';
  if (rules.reviewMessage && message.startsWith(rules.reviewMessage)) return 'review';
  return 'none';
}

// Each class of the status may show only the stages and messages the queue writes for it.
const CONTRADICTIONS = {
  done: {
    stage: ['review', 'claimed'],
    message: ['review'],
  },
  end: {
    stage: ['finished', 'claimed'],
    message: ['done'],
  },
  claimed: {
    stage: ['finished', 'review'],
    message: ['done', 'review'],
  },
};

/**
 * @param {{ status: string, stage: string, message: string }} row the row's texts
 * @param {StateRules} rules
 * @returns {string[]|null} the three classes of the row when they disagree, otherwise null
 */
export function stateDisagreement({ status, stage, message }, rules) {
  let statusClass = statusClassOf(lowerTrim(status), rules);
  if (!statusClass) return null;
  let classes = [statusClass, stageClassOf(String(stage ?? '').trim()), messageClassOf(String(message ?? '').trim(), rules)];
  let rule = CONTRADICTIONS[statusClass];
  let disagrees = rule.stage.includes(classes[1]) || rule.message.includes(classes[2]);
  return disagrees ? classes : null;
}
