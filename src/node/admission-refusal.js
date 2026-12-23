// Agent Pool "not started" refusals, read on the Portal side. Agent Pool decides host admission with
// one policy (packages/agent-pool-mcp/src/runner/host-admission.js) and returns a refusal in
// `structuredContent.admission`; the text patterns below read the messages of an Agent Pool without
// that field. A refusal means the work waits: it is never a failed run.

/**
 * @typedef {object} AdmissionRefusal
 * @property {string} reason cooldown | quota | concurrency | host_memory | host_cpu | host_processes | group_capacity |
 *   orchestrator_busy (the project orchestrator session is in another turn) |
 *   context_unavailable (the mandatory context failed transiently, e.g. a Google Drive 5xx; the card retries)
 *   (provider_disabled is terminal and never classified as a refusal to wait on)
 * @property {string} message
 * @property {number|null} until epoch ms when a known window ends (cooldown, quota)
 * @property {number|null} retryAfterMs
 * @property {object|null} load host snapshot at the refusal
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
];

let scopedReasons = [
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
