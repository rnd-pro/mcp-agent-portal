import { normalizeProviderLimit } from '../iso/workflow-board.js';

const MAX_DETAIL_LENGTH = 400;
const QUOTA_PATTERN = /usage limit|rate limit|quota (?:exceeded|exhausted|reached)|out of credits/i;
const QUOTA_TEXT_WAIT_MS = 15 * 60 * 1000;
const THREAD_BUSY_PATTERN = /already has an active writer/i;
const THREAD_BUSY_WAIT_MS = 30 * 1000;

function taskErrorText(task) {
  let error = task?.error ?? task?.result?.error ?? null;
  let text = typeof error === 'string' ? error : error?.message;
  let trimmed = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  return trimmed || null;
}

/**
 * The error text of a failed run, taken from its runtime tasks (the first task that carries one), cut to a
 * length that fits an escalation detail.
 * @param {{ taskIds?: string[] }} run
 * @param {Map<string, object>|null|undefined} runtimeTasks
 * @returns {string|null}
 */
export function runErrorText(run, runtimeTasks) {
  if (!(runtimeTasks instanceof Map)) return null;
  for (let taskId of run?.taskIds ?? []) {
    let text = taskErrorText(runtimeTasks.get(taskId));
    if (text) return text.slice(0, MAX_DETAIL_LENGTH);
  }
  return null;
}

/**
 * Whether the error text of a run speaks of a spent usage allowance, and when a new run may try. Text can quote
 * anything, so it holds a card for minutes only; a reset hours away comes from Agent Pool's admission.
 * @param {string|null|undefined} text
 * @param {number} now epoch milliseconds
 * @returns {{ retryAt: number }|null}
 */
export function quotaExhaustion(text, now) {
  return QUOTA_PATTERN.test(String(text ?? '')) ? { retryAt: now + QUOTA_TEXT_WAIT_MS } : null;
}

/**
 * How long the provider that refused or ended the run asked to wait (Agent Pool's `providerLimit`), or null for a run
 * that ended on anything else. Such an end says nothing about the work. Error text never decides this.
 * @param {{ taskIds?: string[] }} run
 * @param {Map<string, object>|null|undefined} runtimeTasks
 * @returns {number|null} milliseconds from the end of the run
 */
export function providerLimitWait(run, runtimeTasks) {
  let task = runtimeTasks instanceof Map ? runtimeTasks.get(run?.taskIds?.at(-1)) : null;
  let endedAt = task?.completedAt ?? Date.now();
  let limit = normalizeProviderLimit(task?.providerLimit, endedAt);
  return limit && limit.until - endedAt;
}

/**
 * Until when a provider limit holds the next run, or null for a run that ended on anything else. A limit without a
 * known reset, reported or only named in the error text, holds it for minutes.
 * @param {{ taskIds?: string[] }} run
 * @param {Map<string, object>|null|undefined} runtimeTasks
 * @param {number} endedAt epoch milliseconds
 * @returns {number|null}
 */
export function limitedUntil(run, runtimeTasks, endedAt) {
  let wait = providerLimitWait(run, runtimeTasks);
  if (wait !== null) return endedAt + wait;
  let task = runtimeTasks instanceof Map ? runtimeTasks.get(run?.taskIds?.at(-1)) : null;
  if (task?.providerLimit) return endedAt + QUOTA_TEXT_WAIT_MS;
  return quotaExhaustion(runErrorText(run, runtimeTasks), endedAt)?.retryAt ?? null;
}

/**
 * Whether the run's session thread was still held by the writer of the run before it (a new turn started in the same
 * second the previous one ended), and from when a new run may take it. The holder lets go within moments, so the wait is short.
 * @param {string|null|undefined} text
 * @param {number} now epoch milliseconds
 * @returns {{ retryAt: number }|null}
 */
export function threadBusy(text, now) {
  return THREAD_BUSY_PATTERN.test(String(text ?? '')) ? { retryAt: now + THREAD_BUSY_WAIT_MS } : null;
}
