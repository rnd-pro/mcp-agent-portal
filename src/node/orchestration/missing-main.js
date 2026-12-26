// The question to the owner when the conversation of MAIN no longer exists. Nobody replaces it without that answer.
import { sentence } from '../run-answer-turns.js';
import { NEW_LINES } from './owner-answers.js';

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
      `Answer "${NEW_MAIN.label}" to let one new conversation take over the open work, its results and your replies, or "${WAIT.label}". Write only that line.`,
    ].filter(Boolean).join(' '),
    options: [NEW_MAIN, WAIT],
  };
}

const NEGATIONS = new Set(['no', 'not', 'never', 'don\'t', 'dont', 'stop', 'не', 'нет', 'нельзя', 'никогда', 'nunca', 'jamás']);
const TOPIC = 'new main conversation';

/**
 * @typedef {object} OwnerReply
 * @property {string|null} [optionId]
 * @property {string|null} [body]
 * @property {boolean} [relayed] the body is the whole row of the tracker, and only its new lines answer the question
 * @property {string} [title] of the card: a line on the row can name the card it is for
 */

function answerLines({ body, relayed, title = '' }) {
  let text = body ?? '';
  if (relayed) text = text.split(NEW_LINES)[1]?.split('\n\n')[0] ?? '';
  let name = `${title.toLowerCase()}:`;
  return text.toLowerCase().split('\n').map(line => {
    let words = line.trim().replace(/^-\s+/, '');
    return (title && words.startsWith(name) ? words.slice(name.length) : words).replace(/^["'\s]+|["'\s.!]+$/g, '');
  }).filter(Boolean);
}

let forbids = line => line.includes(TOPIC) || line.split(/[^\p{L}']+/u).some(word => NEGATIONS.has(word));

// A choice is a line with the label alone. Two choices, or another line that denies one, are none.
function chosen(reply) {
  if (reply.optionId) return reply.optionId;
  let options = new Set();
  for (let line of answerLines(reply)) {
    let option = [NEW_MAIN, WAIT].find(item => item.label.toLowerCase() === line);
    if (option) options.add(option.id);
    else if (forbids(line)) return null;
  }
  return options.size === 1 ? [...options][0] : null;
}

/**
 * @param {OwnerReply} reply
 * @returns {boolean}
 */
export function choosesNewMain(reply) {
  return chosen(reply) === NEW_MAIN.id;
}

/**
 * @param {OwnerReply} reply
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
