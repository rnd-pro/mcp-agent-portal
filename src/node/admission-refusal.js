// Agent Pool "not started" refusals, read on the Portal side. Agent Pool decides host admission with
// one policy (packages/agent-pool-mcp/src/runner/host-admission.js) and returns a refusal in
// `structuredContent.admission`; the text patterns below read the messages of an Agent Pool without
// that field. A refusal means the work waits: it is never a failed run.

/**
 * @typedef {object} AdmissionRefusal
 * @property {string} reason cooldown | quota | concurrency | host_memory | host_cpu | host_processes | group_capacity |
 *   orchestrator_busy (the project orchestrator session is in another turn) |
 *   context_unavailable (the mandatory context failed transiently, e.g. a Google Drive 5xx; the card retries)
 *   cli_missing (the provider's CLI is not on PATH; the owner installs it and the card retries)
 *   (provider_disabled is terminal and never classified as a refusal to wait on)
 * @property {string} message
 * @property {number|null} until epoch ms when a known window ends (cooldown, quota)
 * @property {number|null} retryAfterMs
 * @property {object|null} load host snapshot at the refusal
 * @property {string|null} [provider] set on a `cli_missing` refusal
 * @property {'stage'|'board'} [scope] set on a `concurrency` refusal by the board's own explicit limit
 */

let textRules = [
  {
    pattern: /cooldown active until (\S+?Z)/i,
    reason: 'cooldown',
  },
  {
    pattern: /concurrency limit reached/i,
    reason: 'concurrency',
  },
  {
    pattern: /host is constrained \(memory/i,
    reason: 'host_memory',
  },
  {
    pattern: /host is constrained/i,
    reason: 'host_cpu',
  },
  {
    pattern: /host is at its agent limit/i,
    reason: 'host_processes',
  },
  {
    pattern: /at capacity|group_at_capacity|host_at_capacity|ledger_busy|ledger_error/i,
    reason: 'group_capacity',
  },
  {
    pattern: /CLI is not installed or not in PATH/,
    reason: 'cli_missing',
  },
];

const CLI_RETRY_BASE_MS = 60_000;
const CLI_RETRY_MAX_MS = 10 * 60_000;

let scopedReasons = [
  'cli_missing',
  'context_unavailable',
  'group_capacity',
  'cooldown',
  'quota',
  'orchestrator_busy',
  // Capacity is free but waiters ranked ahead hold it: the one ahead may be the next card of this pass.
  'queued',
];

/**
 * @param {string} message
 * @param {number} now
 * @returns {AdmissionRefusal|null}
 */
function refusalFromText(message, now) {
  for (let { pattern, reason } of textRules) {
    let match = message.match(pattern);
    if (!match) continue;
    let until = reason === 'cooldown' ? Date.parse(match[1]) : NaN;
    return {
      reason,
      message,
      until: Number.isFinite(until) ? until : null,
      retryAfterMs: Number.isFinite(until) ? Math.max(0, until - now) : null,
      load: null,
    };
  }
  return null;
}

/**
 * The admission refusal carried by a delegate result or its error text, or null for any other error.
 *
 * @param {{ admission?: object|null, error?: string|null }|string|null|undefined} source
 * @param {number} [now]
 * @returns {AdmissionRefusal|null}
 */
export function classifyAdmissionRefusal(source, now = Date.now()) {
  let refusal = readRefusal(source, now);
  return refusal?.reason === 'cli_missing' ? {
    ...refusal,
    message: missingCliNotice(refusal.message),
    provider: source.admission?.provider ?? null,
  } : refusal;
}

// What the owner reads about a missing CLI: the same text for every card it stops, so it names one outage.
function missingCliNotice(message) {
  let name = message.match(/(\w[\w ]* CLI) is not installed/)?.[1] ?? 'The agent CLI';
  return `${name} was not found. Install it, or restart the Portal if it is installed. Work resumes by itself.`;
}

/**
 * The refusal with the time of the next try: a missing CLI ends with no event, so the wait doubles up to a limit.
 * @param {AdmissionRefusal} refusal
 * @param {{reason?: string, attempts?: number}|null|undefined} previous the card's recorded wait
 * @param {number} now
 * @returns {AdmissionRefusal}
 */
export function withMissingCliRetry(refusal, previous, now) {
  if (refusal.reason !== 'cli_missing') return refusal;
  let attempts = previous?.reason === 'cli_missing' ? Number(previous.attempts) || 0 : 0;
  let retryAfterMs = Math.min(CLI_RETRY_BASE_MS * 2 ** attempts, CLI_RETRY_MAX_MS);
  return {
    ...refusal,
    until: now + retryAfterMs,
    retryAfterMs,
  };
}

function readRefusal(source, now) {
  if (!source) return null;
  if (typeof source === 'string') return refusalFromText(source, now);
  let structured = source.admission;
  // A terminal refusal (a provider that is not enabled) is a failure: waiting cannot admit it.
  if (structured?.terminal) return null;
  if (structured?.notStarted && typeof structured.reason === 'string') {
    return {
      reason: structured.reason,
      message: String(structured.message ?? source.error ?? ''),
      until: Number.isFinite(Number(structured.until)) && structured.until ? Number(structured.until) : null,
      retryAfterMs: Number.isFinite(Number(structured.retryAfterMs)) && structured.retryAfterMs !== null
        ? Number(structured.retryAfterMs)
        : null,
      load: structured.load ?? null,
    };
  }
  return typeof source.error === 'string' ? refusalFromText(source.error, now) : null;
}

/**
 * A refusal that applies to every waiting card alike (host load, the host's agent limit, the pool's
 * concurrency limit), so an admission pass stops after it instead of asking again for each card. A
 * full resource group, a provider cooldown or used-up quota, a busy project orchestrator or an explicit limit of a stage
 * only holds back the cards of that group, provider, project or stage.
 *
 * @param {AdmissionRefusal|null} refusal
 * @returns {boolean}
 */
export function isHostWideRefusal(refusal) {
  return Boolean(refusal) && !refusal.scope && !scopedReasons.includes(refusal.reason);
}
