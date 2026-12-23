const MAX_DETAIL_LENGTH = 400;
const QUOTA_PATTERN = /usage limit|rate limit|quota (?:exceeded|exhausted|reached)|out of credits/i;
const PROVIDER_LIMIT_PATTERN = /hit your (?:[\w-]+ ){0,3}limit|quota window|cooldown active until|rate_limit_error|overloaded_error|\b(?:error|status|http)[:\s]+(?:429|529)\b/i;
const RETRY_CLOCK_PATTERN = /try again at (\d{1,2}):(\d{2})\s*(AM|PM)/i;
const RESET_DURATION_PATTERN = /resets?\s+in\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i;
const ISO_UNTIL_PATTERN = /\buntil\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/i;
const QUOTA_DEFAULT_WAIT_MS = 30 * 60 * 1000;
const QUOTA_RETRY_MARGIN_MS = 60 * 1000;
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
 * Whether a provider refused a run because its usage allowance is spent, and from when a new run may succeed.
 * The retry time comes from the provider's own "try again at H:MM AM/PM" (local clock); without one the card waits a
 * fixed interval (`estimated`).
 * @param {string|null|undefined} text
 * @param {number} now epoch milliseconds
 * @returns {{ retryAt: number, estimated?: boolean }|null}
 */
export function quotaExhaustion(text, now) {
  let source = String(text ?? '');
  if (!QUOTA_PATTERN.test(source)) return null;
  let duration = source.match(RESET_DURATION_PATTERN);
  if (duration && (duration[1] || duration[2] || duration[3])) {
    let totalMs = ((Number(duration[1] || 0) * 3600)
      + (Number(duration[2] || 0) * 60)
      + Number(duration[3] || 0)) * 1000;
    if (totalMs > 0) return { retryAt: now + totalMs + QUOTA_RETRY_MARGIN_MS };
  }
  let until = source.match(ISO_UNTIL_PATTERN);
  if (until) {
    let at = Date.parse(until[1]);
    if (Number.isFinite(at) && at > now) return { retryAt: at + QUOTA_RETRY_MARGIN_MS };
  }
  let clock = source.match(RETRY_CLOCK_PATTERN);
  if (!clock) return { retryAt: now + QUOTA_DEFAULT_WAIT_MS, estimated: true };
  let hours = Number(clock[1]) % 12 + (clock[3].toUpperCase() === 'PM' ? 12 : 0);
  let retry = new Date(now);
  retry.setHours(hours, Number(clock[2]), 0, 0);
  if (retry.getTime() <= now) retry.setDate(retry.getDate() + 1);
  return { retryAt: retry.getTime() + QUOTA_RETRY_MARGIN_MS };
}

/**
 * Whether a run ended on a limit of its provider (a spent allowance, a 429 or an overload). Such an end says
 * nothing about the work, so it spends no attempt of the card.
 * @param {string|null|undefined} text
 * @returns {boolean}
 */
export function isProviderLimit(text) {
  let source = String(text ?? '');
  return QUOTA_PATTERN.test(source) || PROVIDER_LIMIT_PATTERN.test(source);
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
