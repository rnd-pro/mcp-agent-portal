// What the orchestrator reads about an audit run that did not complete.
import { boundedAnswer } from './run-answer-turns.js';

const ANSWER_LIMIT = 2000;

/**
 * @typedef {object} EndedAudit
 * @property {string} id
 * @property {string} status
 * @property {string|null} [error]
 * @property {string|null} [chatId]
 * @property {{ changed?: boolean|null }|null} [readOnlyCheck]
 */

/**
 * @param {EndedAudit} run
 * @returns {string}
 */
export function auditEndCause(run) {
  return run.readOnlyCheck?.changed ? 'it changed the checkout it had to read' : run.error || `it ended as ${run.status}`;
}

/**
 * @param {EndedAudit} run
 * @param {string|null} answer the final answer of the run
 * @returns {string}
 */
export function auditReturnDetail(run, answer) {
  return [
    `The audit run ${run.id} did not complete: ${auditEndCause(run)}. No verdict of it counts and the board starts no new audit by itself. `
      + `Read what the run left${run.chatId ? ` in chat ${run.chatId}` : ''}, then order a new audit or rework.`,
    answer ? `Its last answer:\n${boundedAnswer(answer, ANSWER_LIMIT)}` : 'The board found no readable answer of it.',
  ].join('\n\n');
}
