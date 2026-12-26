// What the board keeps of an audit run that did not complete, and what may follow it. An audit is repeated by itself
// only when nothing in its answer is a verdict: after a FAIL, only an order of the orchestrator starts a new one.
import { boundedAnswer } from './run-answer-turns.js';
import { auditVerdict, namesVerdict } from './workflow-run-markers.js';
import { limitedUntil } from './workflow-run-error.js';

const ANSWER_LIMIT = 2000;

/**
 * @typedef {object} AuditEnd
 * @property {'pass'|'fail'|'unclear'|'none'} verdict 'unclear' when the answer names a verdict that cannot be read
 * @property {string|null} answer the bounded answer that names a verdict
 * @property {number|null} limitedUntil until when a provider limit holds the next run
 */

/**
 * @param {{ taskIds?: string[] }} run
 * @param {Map<string, object>} runtimeTasks
 * @param {string|null} answer the final answer of the run
 * @param {number} endedAt
 * @returns {AuditEnd}
 */
export function auditEndOf(run, runtimeTasks, answer, endedAt) {
  let isNamed = namesVerdict(answer);
  return {
    verdict: auditVerdict(answer) ?? (isNamed ? 'unclear' : 'none'),
    answer: isNamed ? boundedAnswer(answer, ANSWER_LIMIT) : null,
    limitedUntil: limitedUntil(run, runtimeTasks, endedAt),
  };
}

/**
 * Whether the board may repeat this ended audit without an order.
 * @param {{ auditEnd?: AuditEnd|null, readOnlyCheck?: { changed?: boolean|null }|null }} run
 * @returns {boolean}
 */
export function isRepeatableAudit(run) {
  return run.auditEnd?.verdict === 'none' && run.readOnlyCheck?.changed !== true;
}

/**
 * What the orchestrator reads about an audit that is not repeated.
 * @param {{ id: string, status: string, error?: string|null, auditEnd?: AuditEnd|null, readOnlyCheck?: { changed?: boolean|null }|null }} run
 * @param {string} cardId
 * @returns {string}
 */
export function auditReturnDetail(run, cardId) {
  let { verdict, answer } = run.auditEnd ?? {};
  let outcome = {
    pass: 'ended with the verdict PASS, which does not count',
    fail: 'ended with the verdict FAIL',
    none: 'gave no verdict',
  }[verdict] ?? 'gave no readable verdict';
  let cause = run.readOnlyCheck?.changed ? 'it changed the checkout it had to read' : run.error || `it ended as ${run.status}`;
  return [
    `The audit run ${run.id} of ${cardId} ${outcome}: ${cause}. The work is not audited. Read its changes, then order a new audit or rework.`,
    answer && `Its answer:\n${answer}`,
  ].filter(Boolean).join('\n\n');
}
