import { normalizeWorkflowUsage } from '../../iso/workflow-board.js';

/**
 * The task record's usage breakdown from Agent Pool run stats, or null when the runner reported none.
 *
 * @param {object|null|undefined} stats
 * @returns {object|null}
 */
export function runUsage(stats) {
  let tokens = stats?.tokens;
  if (!tokens || typeof tokens !== 'object') return null;
  return normalizeWorkflowUsage({
    input: tokens.input,
    output: tokens.output,
    cacheRead: tokens.cacheRead ?? tokens.cachedInput,
    cacheWrite: tokens.cacheWrite,
    subagents: stats.subagents?.count,
    subagentTokens: stats.subagents?.tokens,
    helperTokens: stats.helper?.tokens,
    consultations: stats.consultations?.count,
    consultTokens: stats.consultations?.tokens,
    guardRefusals: stats.guard?.refused,
    contextTokens: stats.contextTokens,
    models: stats.models,
    subagentItems: stats.subagentItems,
    consultationTaskIds: stats.consultations?.taskIds,
  });
}

/**
 * The run's API-equivalent estimate in USD from Agent Pool run stats, or null when the runner reported none
 * (unknown, never 0). It is an estimate at API prices, not a charge.
 *
 * @param {object|null|undefined} stats
 * @returns {number|null}
 */
export function runCost(stats) {
  let value = stats?.cost;
  if (value === null || value === undefined || value === '') return null;
  let cost = Number(value);
  return Number.isFinite(cost) && cost >= 0 ? cost : null;
}

/**
 * The API-equivalent estimate in USD that an Agent Pool run summary reports, or null. Agent Pool writes
 * "- API-equivalent estimate: $X"; summaries of earlier versions wrote "- Cost: $X".
 *
 * @param {string} text
 * @returns {number|null}
 */
export function reportedEstimate(text) {
  let match = String(text ?? '').match(/^- (?:API-equivalent estimate|Cost):\s*\$?([\d.]+)/im);
  return match ? parseFloat(match[1]) : null;
}
