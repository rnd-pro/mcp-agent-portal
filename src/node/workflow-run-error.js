import { normalizeProviderLimit } from '../iso/workflow-board.js';

const MAX_DETAIL_LENGTH = 400;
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
 * The provider whose account has no credits left, or null. No wait ends that: a person has to act. Agent Pool has tried
 * the other profiles of the group itself.
 * @param {{ provider?: string, providerLimit?: { kind?: string } }|null|undefined} task
 * @returns {string|null}
 */
export function outOfCredits(task) {
  return task?.providerLimit?.kind === 'credits' ? task.provider ?? 'the provider' : null;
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
