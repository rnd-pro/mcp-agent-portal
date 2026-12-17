import { tPortal } from '../../common/localization.js';
import { formatTokens, latestRun } from './workflow-card-telemetry.js';

// Card face and board header chips for the execution facts the projection derives once per card
// (src/iso/workflow-board-overview.js): waiting reason, routing refusal, model route, token usage with
// sub-agents, hierarchy, and the board's admission queue and host load. Same chip contract as
// workflow-card-presentation.js; every label comes from portal.workflow.* keys.

const WAITING_KINDS = {
  capacity: 'state',
  dependency: 'dep-blocked',
  human: 'warning',
  backoff: 'warning',
  return: 'warning',
  run_error: 'warning',
};

const WAITING_ICONS = {
  capacity: 'hourglass_top',
  dependency: 'lock',
  human: 'person',
  backoff: 'schedule',
  return: 'reply',
  run_error: 'sync_problem',
};

const RETRYING_WAITS = new Set([
  'capacity',
  'backoff',
]);

const CAPACITY_STATE_KINDS = {
  constrained: 'error',
  busy: 'warning',
};

const QUOTA_STATUS_KINDS = {
  allowed_warning: 'warning',
};

function asText(value) {
  return String(value ?? '').trim();
}

function translated(key, params, fallbackKey) {
  let value = tPortal(key, params);
  return value === `portal.${key}` && fallbackKey ? tPortal(fallbackKey, params) : value;
}

function formatClock(ms) {
  let date = new Date(Number(ms));
  if (!Number.isFinite(date.getTime()) || !Number(ms)) return '';
  return date.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * The localized label of a card's waiting record: the capacity cause when Agent Pool reported one.
 * @param {object|null} waiting projected `card.waiting`
 * @returns {string}
 */
export function waitingLabel(waiting) {
  let reason = asText(waiting?.reason);
  if (!reason) return '';
  let cause = asText(waiting.cause);
  if (reason === 'capacity' && cause) {
    return translated(`workflow.waiting.cause.${cause}`, {}, 'workflow.waiting.capacity');
  }
  return translated(`workflow.waiting.${reason}`, {}, 'workflow.waiting.other');
}

/**
 * @param {object|null} waiting
 * @returns {string} the reason, the pool's message, attempts and the next retry, for a title
 */
export function waitingDetail(waiting) {
  if (!waiting?.reason) return '';
  let attempts = Number(waiting.attempts);
  // A dependency or human wait ends on an event; its dueAt is only the next reconcile check, not a retry.
  let retry = RETRYING_WAITS.has(waiting.reason) ? formatClock(waiting.dueAt) : '';
  return [
    waitingLabel(waiting),
    asText(waiting.message),
    attempts > 0 ? tPortal('workflow.waiting.attempts', { count: attempts }) : '',
    retry ? tPortal('workflow.waiting.retryAt', { time: retry }) : '',
  ].filter(Boolean).join(' · ');
}

/**
 * The face chip of a waiting card, or null when it is not waiting.
 * @param {object} card normalized card
 */
export function waitingChip(card = {}) {
  let reason = asText(card.waiting?.reason);
  if (!reason) return null;
  return {
    label: waitingLabel(card.waiting),
    icon: WAITING_ICONS[reason] ?? 'hourglass_empty',
    kind: WAITING_KINDS[reason] ?? 'warning',
    title: waitingDetail(card.waiting),
  };
}

/**
 * The newest routing refusal when it is newer than the card's last routed run: a failure, shown apart
 * from waits. Null when the card ran after it or was never refused.
 * @param {object} card normalized card
 */
export function activeRefusal(card = {}) {
  let refusal = Array.isArray(card.refusals) ? card.refusals[0] : null;
  if (!refusal) return null;
  let routedAt = Number(card.routing?.at) || 0;
  return (Number(refusal.at) || 0) >= routedAt ? refusal : null;
}

export function refusalText(refusal = {}) {
  return [
    asText(refusal.reason),
    asText(refusal.message),
    [refusal.provider, refusal.model, refusal.tier].map(asText).filter(Boolean).join(' / '),
  ].filter(Boolean).join(' · ');
}

export function refusalChip(card = {}) {
  let refusal = activeRefusal(card);
  if (!refusal) return null;
  return {
    label: tPortal('workflow.card.refused', { reason: asText(refusal.reason) || asText(refusal.kind) }),
    icon: 'block',
    kind: 'error',
    title: refusalText(refusal),
  };
}

/**
 * The requested and the effective reasoning effort of a run, labelled apart. The effective value is the one
 * the runner reported; where it reported none the text says so and never repeats the requested value.
 * @param {{requested?: string|null, effective?: string|null, source?: string|null, mismatch?: boolean}|null|undefined} effort
 * @returns {string[]}
 */
export function effortParts(effort) {
  let requested = asText(effort?.requested);
  let effective = asText(effort?.effective);
  if (!requested && !effective) return [];
  return [
    requested ? tPortal('workflow.route.effort', { effort: requested }) : '',
    requested && asText(effort?.source) ? tPortal('workflow.route.effortSource', { source: effort.source }) : '',
    effective ? tPortal('workflow.route.effortEffective', { effort: effective }) : tPortal('workflow.route.effortNotReported'),
    effort?.mismatch ? tPortal('workflow.route.effortDiffers') : '',
  ].filter(Boolean);
}

/**
 * @param {object|null} routing projected `card.routing` (the newest run that ran)
 * @returns {string} provider, model, tier, source and reason, for a title or an inspector row
 */
export function routingText(routing) {
  if (!routing) return '';
  return [
    [routing.provider, routing.model].map(asText).filter(Boolean).join(' / '),
    asText(routing.tier) ? tPortal('workflow.route.tier', { tier: routing.tier }) : '',
    asText(routing.source) ? tPortal('workflow.route.source', { source: routing.source }) : '',
    asText(routing.reason),
    asText(routing.subagentModel) ? tPortal('workflow.route.subagents', { model: routing.subagentModel }) : '',
    ...effortParts(routing.effort),
  ].filter(Boolean).join(' · ');
}

export function modelChip(card = {}) {
  let model = asText(card.routing?.model);
  if (!model) return null;
  let effort = asText(card.routing?.effort?.effective) || asText(card.routing?.effort?.requested);
  return {
    label: effort ? `${model} · ${effort}` : model,
    icon: 'psychology',
    kind: '',
    title: routingText(card.routing),
  };
}

/**
 * @param {object|null} usage projected `card.usage` (all runs)
 * @returns {string} the breakdown for a title or an inspector row
 */
export function usageText(usage) {
  if (!usage) return '';
  let part = (key, value) => (Number(value) > 0 ? tPortal(key, { tokens: formatTokens(value) }) : '');
  return [
    tPortal('workflow.usage.total', {
      tokens: formatTokens(usage.tokens) || '0',
      runs: usage.runs ?? 0,
    }),
    part('workflow.usage.input', usage.input),
    part('workflow.usage.output', usage.output),
    part('workflow.usage.cacheRead', usage.cacheRead),
    Number(usage.subagents) > 0 ? tPortal('workflow.usage.subagents', {
      count: usage.subagents,
      tokens: formatTokens(usage.subagentTokens) || '0',
    }) : '',
    part('workflow.usage.helper', usage.helperTokens),
    Number(usage.consultations) > 0 ? tPortal('workflow.usage.consultations', {
      count: usage.consultations,
      tokens: formatTokens(usage.consultTokens) || '0',
    }) : '',
    Number.isFinite(Number(usage.cost)) && usage.cost !== null
      ? tPortal('workflow.usage.cost', { cost: Number(usage.cost).toFixed(4) })
      : '',
    Number(usage.guardRefusals) > 0 ? tPortal('workflow.usage.guardRefusals', { count: usage.guardRefusals }) : '',
    Number(usage.unknownRuns) > 0 ? tPortal('workflow.usage.unknownRuns', { count: usage.unknownRuns }) : '',
    Number(usage.unknownCostRuns) > 0 ? tPortal('workflow.usage.unknownCost', { count: usage.unknownCostRuns }) : '',
  ].filter(Boolean).join(' · ');
}

/**
 * Card tokens over all runs, sub-agents included; falls back to the newest run when the projection
 * carried no usage summary.
 * @param {object} card normalized card
 */
export function tokensChip(card = {}) {
  let usage = card.usage;
  let tokens = formatTokens(usage ? usage.tokens : latestRun(card)?.tokens);
  if (!tokens) return null;
  let subagents = Number(usage?.subagents) || 0;
  return {
    label: subagents
      ? tPortal('workflow.card.tokensWithSubagents', { tokens, count: subagents })
      : tPortal('workflow.card.tokens', { tokens }),
    icon: 'toll',
    kind: '',
    title: usageText(usage),
  };
}

export function childrenChip(card = {}) {
  let count = Array.isArray(card.childCardIds) ? card.childCardIds.length : 0;
  if (!count) return null;
  return {
    label: String(count),
    icon: 'account_tree',
    kind: '',
    title: tPortal('workflow.card.childrenTitle', { count }),
  };
}

/**
 * The board header's queue and host load chips, from the projection's admission queue summary and the
 * host load Agent Pool reports (the same reading its admission policy uses).
 * @param {object} queue projection `queue`
 * @param {object} systemLoad projection `systemLoad`
 * @returns {object[]}
 */
// `activeRuns` is the board's own count of running runs; it covers a Pool reading that is not yet current.
export function boardLoadChips(queue = {}, systemLoad = {}, activeRuns = 0) {
  let depth = Number(queue?.depth) || 0;
  let waiting = queue?.waiting && typeof queue.waiting === 'object' ? queue.waiting : {};
  let waitingCount = Number(queue?.waitingCount) || 0;
  let causes = Object.entries(waiting)
    .map(([cause, count]) => `${translated(`workflow.waiting.cause.${cause}`, {}, 'workflow.waiting.capacity')}: ${count}`);
  let chips = [{
    label: waitingCount
      ? tPortal('workflow.load.queueWaiting', { depth, waiting: waitingCount })
      : tPortal('workflow.load.queue', { depth }),
    icon: 'queue',
    kind: waitingCount ? 'warning' : '',
    title: [
      tPortal('workflow.load.queueTitle', { depth }),
      ...causes,
      queue?.oldestEnqueuedAt ? tPortal('workflow.load.oldest', { time: formatClock(queue.oldestEnqueuedAt) }) : '',
    ].filter(Boolean).join(' · '),
  }];
  let capacity = systemLoad?.capacity ?? {};
  if (!systemLoad?.available) {
    chips.push({
      label: tPortal('workflow.load.unknown'),
      icon: 'speed',
      kind: '',
      title: [
        tPortal('workflow.load.unknownTitle'),
        asText(capacity.cause),
      ].filter(Boolean).join(' · '),
    });
    // The board's own running runs are known without Agent Pool's reading.
    chips.push({
      label: tPortal('workflow.load.agents', { count: Math.max(Number(capacity.runningTaskCount) || 0, activeRuns) }),
      icon: 'smart_toy',
      kind: '',
      title: tPortal('workflow.load.unknownTitle'),
    });
    return chips;
  }
  let state = asText(capacity.state);
  let kind = CAPACITY_STATE_KINDS[state] ?? '';
  let cpu = Number(systemLoad.cpu?.loadRatio1m);
  let memory = Number(systemLoad.memory?.usedRatio);
  let agentLimit = Number(capacity.recommendedMaxParallelTasks);
  let running = Math.max(Number(capacity.runningTaskCount ?? systemLoad.agents?.ours) || 0, activeRuns);
  chips.push({
    label: tPortal('workflow.load.host', {
      cpu: Number.isFinite(cpu) ? cpu.toFixed(2) : '?',
      memory: Number.isFinite(memory) ? Math.round(memory * 100) : '?',
    }),
    icon: 'speed',
    kind,
    title: [
      tPortal('workflow.load.hostTitle', { state: state || '?' }),
      asText(capacity.reason),
    ].filter(Boolean).join(' · '),
  });
  chips.push({
    label: Number.isFinite(agentLimit) && agentLimit > 0
      ? tPortal('workflow.load.agentsOfLimit', { count: running, limit: agentLimit })
      : tPortal('workflow.load.agents', { count: running }),
    icon: 'smart_toy',
    kind: '',
    title: tPortal('workflow.load.agentsTitle', {
      ours: Number(systemLoad.agents?.ours) || 0,
      external: Number(systemLoad.agents?.external) || 0,
    }),
  });
  return chips;
}

/**
 * The board header's quota chip: the subscription quota window as the CLI last reported it with a run.
 * The CLI reports no quota before the first call of a window, so the chip says when it is unknown.
 * @param {object|null} quota projection `quota`
 * @returns {object|null}
 */
export function boardQuotaChip(quota = null) {
  if (!quota) return null;
  if (!quota.known) {
    return {
      label: tPortal('workflow.load.quotaUnknown'),
      icon: 'data_usage',
      kind: '',
      title: tPortal('workflow.load.quotaUnknownTitle'),
    };
  }
  let rejected = quota.status === 'rejected';
  let utilization = Number(quota.utilization);
  return {
    label: rejected && quota.resetsAt
      ? tPortal('workflow.load.quotaRejected', { time: formatClock(quota.resetsAt) })
      : tPortal('workflow.load.quota', { utilization: Number.isFinite(utilization) ? Math.round(utilization * 100) : '?' }),
    icon: 'data_usage',
    kind: rejected || quota.overage ? 'error' : QUOTA_STATUS_KINDS[quota.status] ?? '',
    title: tPortal('workflow.load.quotaTitle', {
      provider: asText(quota.provider) || '?',
      window: asText(quota.window) || '?',
      status: asText(quota.status) || '?',
      time: quota.observedAt ? formatClock(quota.observedAt) : '?',
    }),
  };
}
