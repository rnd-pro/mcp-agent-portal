/**
 * @typedef {{
 *   metadata?: {tracker?: {taskNumber?: unknown}},
 *   raw?: {metadata?: {tracker?: {taskNumber?: unknown}}},
 * }} WorkflowTaskNumberCard
 */

/**
 * @param {WorkflowTaskNumberCard | null | undefined} card
 * @returns {string}
 */
export function workflowTaskNumber(card) {
  let tracker = card?.metadata?.tracker ?? card?.raw?.metadata?.tracker;
  let value = tracker?.taskNumber;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : '';
  }
  if (typeof value !== 'string') return '';
  let digits = value.trim().replace(/^#\s*/, '');
  return /^\d+$/.test(digits) ? digits : '';
}
