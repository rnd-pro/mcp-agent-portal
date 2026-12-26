// The question to the owner when the conversation of MAIN no longer exists. Nobody replaces it without that answer.
import { sentence } from '../run-answer-turns.js';

const NEW_MAIN = {
  id: 'new_main_conversation',
  label: 'Start a new MAIN conversation with the present state',
};
const WAIT = {
  id: 'wait',
  label: 'Do nothing yet',
};

/**
 * @param {{detail: string, missingSession: string, repeated?: boolean}} block
 * @returns {{detail: string, options: Array<{id: string, label: string}>}}
 */
export function missingMainQuestion({ detail, missingSession, repeated }) {
  return {
    detail: [
      repeated ? 'Your reply is kept for MAIN, but MAIN cannot read it yet.' : null,
      `The conversation of MAIN (${missingSession}) is missing, so MAIN cannot go on. ${sentence(detail.split(' Inspect its context')[0])}`,
      `Answer "${NEW_MAIN.label}" to let one new conversation take over the open work, its results and your replies, or "${WAIT.label}".`,
    ].filter(Boolean).join(' '),
    options: [NEW_MAIN, WAIT],
  };
}

// The tracker relays the text of the whole row with the new lines last, so the last option named there is the answer.
function chosen({ optionId, body }) {
  if (optionId) return optionId;
  let lines = (body ?? '').toLowerCase().split('\n')
    .map(line => line.replace(/^\s*(?:-\s+|[\w ]+:\s*)/, '').replace(/^["'\s]+|["'\s.!]+$/g, ''));
  return [NEW_MAIN, WAIT].map(option => ({ id: option.id, at: lines.lastIndexOf(option.label.toLowerCase()) }))
    .filter(item => item.at >= 0).sort((a, b) => b.at - a.at)[0]?.id ?? null;
}

/**
 * @param {{optionId?: string|null, body?: string}} reply
 * @returns {boolean}
 */
export function choosesNewMain(reply) {
  return chosen(reply) === NEW_MAIN.id;
}

/**
 * @param {{optionId?: string|null, body?: string}} reply
 * @returns {boolean}
 */
export function choosesToWait(reply) {
  return chosen(reply) === WAIT.id;
}

/**
 * What the first turn of the new conversation reads beside the checkpoint and the task.
 * @param {Array<{id: string, title: string, columnId: string, closedAs: string|null}>} children
 * @returns {string}
 */
export function newMainBrief(children) {
  return [
    'The owner ordered a new conversation of MAIN: the earlier one is missing. Continue the open work from the checkpoint, the board and the results below. Do not repeat finished work.',
    ...children.map(child => `Child card ${child.id} "${child.title}": ${child.closedAs ?? `open in ${child.columnId}`}.`),
  ].join('\n');
}
