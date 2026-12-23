// Card and board facts the Kanban reads (board face, inspector, header), derived once from the board's
// own records: runs, queue entries and the project orchestrator registry. Pure and shared by the
// server projection and the web board, so the global and the project-filtered view read one shape.

import { addWorkflowUsage, isRecoveryRecord } from './workflow-board.js';

/** Card kinds that are internal coordination records, never shown as board cards. */
const INTERNAL_CARD_KINDS = new Set([
  'join',
]);

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  let number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function textOrNull(value) {
  let text = String(value ?? '').trim();
  return text || null;
}

function runRecency(run) {
  return finiteOrNull(run?.updatedAt) ?? finiteOrNull(run?.completedAt) ?? finiteOrNull(run?.startedAt) ?? 0;
}

function newestFirst(runs) {
  return asArray(runs).slice().sort((a, b) => runRecency(b) - runRecency(a));
}

/**
 * Whether a stored card is an internal coordination record (a decomposition join barrier) rather than
 * work: the board projection leaves it out and its owner card carries the hierarchy instead.
 * @param {object} card
 * @returns {boolean}
 */
export function isInternalOperationCard(card = {}) {
  return INTERNAL_CARD_KINDS.has(String(card?.kind ?? '').trim().toLowerCase());
}

/**
 * The card's own usage over all its runs. `tokens` already includes sub-agents and helper calls (Agent
 * Pool counts them in the run total); `subagentTokens` and `helperTokens` are their shares, and
 * consultations the runs initiated are a separate share (`consultTokens`), never added to `tokens`.
 * `cost` sums the API-equivalent cost of the runs that reported one; runs without a reported total or
 * cost are counted in `unknownRuns` and `unknownCostRuns`, never as 0. The recovery record lists the tasks of
 * the other runs and is left out. Null when no run reported anything.
 * @param {object[]} runs
 * @returns {object|null}
 */
export function summarizeCardUsage(runs = []) {
  let totals = {
    tokens: 0,
    runs: 0,
    unknownRuns: 0,
    cost: null,
    unknownCostRuns: 0,
  };
  let reported = false;
  for (let run of asArray(runs)) {
    if (isRecoveryRecord(run)) continue;
    let usage = run?.usage && typeof run.usage === 'object' ? run.usage : {};
    let tokens = finiteOrNull(run?.tokens);
    let agentRun = Boolean(run?.routing) || tokens !== null || Object.keys(usage).length > 0;
    if (!agentRun) continue;
    totals.runs += 1;
    if (tokens === null) {
      totals.unknownRuns += 1;
    } else {
      totals.tokens += tokens;
      reported = true;
    }
    let cost = finiteOrNull(run?.cost);
    if (cost === null) {
      totals.unknownCostRuns += 1;
    } else {
      totals.cost = (totals.cost ?? 0) + cost;
    }
    if (Object.keys(usage).length) {
      addWorkflowUsage(totals, usage);
      reported = true;
    }
  }
  return reported ? totals : null;
}

/**
 * The reasoning effort of a run: the requested value (the route's, from the group role binding or the task) and
 * the effective value its runner reported, which is null where the runner cannot report it. A mismatch is
 * only claimed when both are known.
 * @param {object|null|undefined} run
 * @returns {{requested: string|null, effective: string|null, source: string|null, mismatch: boolean}}
 */
export function runReasoningEffort(run) {
  let routing = run?.routing ?? {};
  let requested = textOrNull(routing.requestedReasoningEffort) ?? textOrNull(routing.reasoningEffort) ?? textOrNull(run?.effortCheck?.requested);
  let effective = textOrNull(run?.effortCheck?.effective);
  return {
    requested,
    effective,
    source: textOrNull(routing.reasoningEffortSource),
    mismatch: Boolean(requested && effective && requested !== effective),
  };
}

/**
 * The routing decision of the card's newest run that was routed to a model (provider, model, tier,
 * source, reason, the stage role, the forced sub-agent model), or null. Refused routes are refusals,
 * not the card's route.
 * @param {object[]} runs
 * @returns {object|null}
 */
export function latestCardRouting(runs = []) {
  let run = newestFirst(runs).find(item => item?.routing?.model && !item.routing.refused);
  if (!run) return null;
  return {
    ...run.routing,
    effort: runReasoningEffort(run),
    runId: run.id ?? null,
    role: textOrNull(run.routing.role) ?? textOrNull(run.leaseOwner),
    at: runRecency(run) || null,
  };
}

/**
 * Runs the routing policy refused (disabled provider, tier guard, unknown model). These are failures,
 * listed apart from capacity waits, newest first.
 * @param {object[]} runs
 * @returns {object[]}
 */
export function cardRoutingRefusals(runs = []) {
  return newestFirst(runs)
    .filter(run => run?.routing?.refused === true)
    .map(run => ({
      runId: run.id ?? null,
      kind: textOrNull(run.routing.kind) ?? 'routing',
      reason: textOrNull(run.routing.reason),
      message: textOrNull(run.routing.message),
      provider: textOrNull(run.routing.provider),
      model: textOrNull(run.routing.model),
      tier: textOrNull(run.routing.tier),
      stage: textOrNull(run.routing.stage),
      at: finiteOrNull(run.updatedAt) ?? finiteOrNull(run.startedAt),
    }));
}

/**
 * The project orchestrator session a card belongs to: the one its runs went through, else the
 * project's registered session. Null when the project has none yet.
 * @param {object} card
 * @param {object[]} orchestrators projectOrchestrators registry records
 * @returns {object|null}
 */
export function cardProjectOrchestrator(card = {}, orchestrators = []) {
  let records = asArray(orchestrators);
  let runKey = newestFirst(card.runs).map(run => textOrNull(run?.projectOrchestrator)).find(Boolean);
  let record = (runKey && records.find(item => item?.key === runKey))
    ?? records.find(item => card.projectId && item?.projectId === card.projectId)
    ?? null;
  if (!record) return null;
  return {
    key: record.key,
    chatId: textOrNull(record.chatId),
    provider: textOrNull(record.provider),
    turns: finiteOrNull(record.turns) ?? 0,
    lastTurnCardId: textOrNull(record.lastTurn?.cardId),
  };
}

/**
 * The admission queue of a board scope: depth, the oldest entry, entries per resource group, and the
 * live Agent Pool refusals by cause (host_cpu, host_memory, concurrency, cooldown, orchestrator_busy...).
 * `missingClis` holds the providers whose agent CLI is missing, without the cards a pause holds.
 * @param {object[]} entries workflowQueueEntries records of the scope
 * @param {{held?: (entry: object) => boolean}} [options] held: whether a pause holds the entry's card
 * @returns {{depth: number, oldestEnqueuedAt: number|null, perGroupDepth: object, waiting: object, waitingCount: number, missingClis: string[]}}
 */
export function summarizeAdmissionQueue(entries = [], { held = () => false } = {}) {
  let summary = {
    depth: 0,
    oldestEnqueuedAt: null,
    perGroupDepth: {},
    waiting: {},
    waitingCount: 0,
    missingClis: [],
  };
  for (let entry of asArray(entries)) {
    summary.depth += 1;
    let enqueuedAt = finiteOrNull(entry?.enqueuedAt);
    if (enqueuedAt !== null && (summary.oldestEnqueuedAt === null || enqueuedAt < summary.oldestEnqueuedAt)) {
      summary.oldestEnqueuedAt = enqueuedAt;
    }
    let group = textOrNull(entry?.groupKey) ?? 'board';
    summary.perGroupDepth[group] = (summary.perGroupDepth[group] ?? 0) + 1;
    let missing = entry?.capacityWait?.missingCli?.provider;
    let cause = missing ? 'cli_missing' : textOrNull(entry?.capacityWait?.reason);
    if (cause) {
      summary.waiting[cause] = (summary.waiting[cause] ?? 0) + 1;
      summary.waitingCount += 1;
      if (missing && !summary.missingClis.includes(missing) && !held(entry)) summary.missingClis.push(missing);
    }
  }
  return summary;
}
