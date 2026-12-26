// Agent Pool "not started" refusals, read on the Portal side. Agent Pool decides host admission with
// one policy (packages/agent-pool-mcp/src/runner/host-admission.js) and returns a refusal in
// `structuredContent.admission`; the text patterns below read the messages of an Agent Pool without
// that field. A refusal means the work waits: it is never a failed run.

import { PROVIDER_CLI_NAMES, providerCliName } from '../iso/provider-clis.js';

/**
 * @typedef {object} AdmissionRefusal
 * @property {string} reason cooldown | quota | concurrency | host_memory | host_cpu | host_processes | group_capacity |
 *   orchestrator_busy (the project orchestrator session is in another turn) |
 *   file_claims (another card holds files of the card in the shared copy, until its commit) |
 *   context_unavailable (the mandatory context failed transiently, e.g. a Google Drive 5xx; the card retries)
 *   prompt_failed (the task text could not be built; the card retries a few times)
 *   start_failed (the last orchestrator turns failed to start; the card retries over an hour)
 *   server_not_running (Agent Pool has no process; every card waits for it)
 *   cli_missing (the provider's CLI is not on PATH; the owner installs it and the card retries)
 *   (provider_disabled is terminal and never classified as a refusal to wait on)
 * @property {string} message
 * @property {number|null} until epoch ms when a known window ends (cooldown, quota)
 * @property {number|null} retryAfterMs
 * @property {object|null} load host snapshot at the refusal
 * @property {{metric: string, actual?: number, limit?: number}|null} [limit] what the decision compared
 * @property {string|null} [provider] set on a `cli_missing` refusal
 * @property {'stage'|'board'} [scope] set on a `concurrency` refusal by the board's own explicit limit
 */

// The owner reads the same text for every card a missing CLI stops: it names one outage.
function missingCliRefusal(provider) {
  return {
    reason: 'cli_missing',
    message: `${providerCliName(provider)} CLI was not found. Install it, or restart the Portal if it is installed. Work resumes by itself.`,
    provider,
    until: null,
    retryAfterMs: null,
    load: null,
  };
}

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
    pattern: new RegExp(`^(?:❌ )?(${Object.values(PROVIDER_CLI_NAMES).join('|')}) CLI is not installed or not in PATH`),
    reason: 'cli_missing',
  },
];

const CLI_RETRY_BASE_MS = 60_000;
const CLI_RETRY_MAX_MS = 10 * 60_000;

let scopedReasons = [
  'cli_missing',
  'context_unavailable',
  'prompt_failed',
  'start_failed',
  'group_capacity',
  'cooldown',
  'quota',
  'orchestrator_busy',
  'file_claims',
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
    if (reason === 'cli_missing') {
      return missingCliRefusal(Object.keys(PROVIDER_CLI_NAMES).find(provider => PROVIDER_CLI_NAMES[provider] === match[1]));
    }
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
    if (structured.reason === 'cli_missing') return missingCliRefusal(structured.provider);
    return {
      reason: structured.reason,
      message: String(structured.message ?? source.error ?? ''),
      until: Number.isFinite(Number(structured.until)) && structured.until ? Number(structured.until) : null,
      retryAfterMs: Number.isFinite(Number(structured.retryAfterMs)) && structured.retryAfterMs !== null
        ? Number(structured.retryAfterMs)
        : null,
      load: structured.load ?? null,
      limit: structured.limit ?? null,
    };
  }
  return typeof source.error === 'string' ? refusalFromText(source.error, now) : null;
}

/**
 * The wait of a card whose failed run turned out to be ended by a provider limit.
 * @param {object} card
 * @param {number} now
 * @returns {AdmissionRefusal|null}
 */
export function providerLimitRefusal(card, now) {
  let { provider, until } = card.metadata?.orchestratorTurn?.providerLimit ?? {};
  return until > now ? {
    reason: 'cooldown',
    message: `Provider "${provider}" cooldown active until ${new Date(until).toISOString()}`,
    until,
    retryAfterMs: until - now,
    load: null,
  } : null;
}

/**
 * The refusal with the time of the next try: a missing CLI ends with no event, so the wait doubles up to a limit.
 * @param {AdmissionRefusal} refusal
 * @param {{missingCli?: {attempts: number}}|null|undefined} previous the card's recorded wait
 * @param {number} now
 * @returns {AdmissionRefusal}
 */
export function withMissingCliRetry(refusal, previous, now) {
  if (refusal.reason !== 'cli_missing') return refusal;
  let retryAfterMs = Math.min(CLI_RETRY_BASE_MS * 2 ** (previous?.missingCli?.attempts ?? 0), CLI_RETRY_MAX_MS);
  return {
    ...refusal,
    until: now + retryAfterMs,
    retryAfterMs,
  };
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
