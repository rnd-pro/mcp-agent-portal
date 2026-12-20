import { reviewVerdict, scopeRevision } from '../owner-controls/independent-audit.js';
import { latestCompletedExecution } from '../owner-controls/audit-evidence.js';
import { hasIndependentReviewer } from './evidence.js';

/**
 * @typedef {{runCount: number, costUsd: number|null, durationMs: number|null, review: string|null}} Metrics
 */

/**
 * Summarize recorded runs of one card. Unknown costs and incomplete durations stay unknown.
 * @param {import('../state-graph.js').StateGraph} graph
 * @param {string} cardId
 * @param {number|null} revision
 * @returns {Metrics}
 */
export function cardMetrics(graph, cardId, revision = null) {
  let card = graph.get('workflowCards/' + cardId);
  let cardRuns = Object.values(graph.get('workflowRuns') ?? {}).filter(run => run.cardId === cardId);
  let runs = cardRuns.filter(run => revision === null || run.inputRevision === revision
    || (run.inputRevision == null && card?.metadata?.tracker?.revision == null));
  let audit = card?.metadata?.independentAudit;
  let execution = latestCompletedExecution(runs);
  let review = audit?.readOnly === true && audit.completedAt
    && hasIndependentReviewer(card, cardRuns, audit.reviewer)
    && reviewVerdict(audit.findings) === audit.status
    && audit.scopeRevision === (card ? scopeRevision(card) : null)
    && audit?.artifactRevision && audit.artifactRevision === execution?.verification?.artifactRevision
    ? audit.status : null;
  let costs = runs.map(run => run.cost);
  let durations = runs.map(run => Number.isFinite(run.completedAt) && Number.isFinite(run.startedAt)
    ? Math.max(0, run.completedAt - run.startedAt) : null);
  return {
    runCount: runs.length,
    costUsd: costs.length && costs.every(Number.isFinite) ? costs.reduce((sum, cost) => sum + cost, 0) : null,
    durationMs: durations.length && durations.every(Number.isFinite)
      ? durations.reduce((sum, duration) => sum + duration, 0) : null,
    review,
  };
}

/**
 * @param {Metrics} baseline
 * @param {Metrics} outcome
 * @returns {{baseline: Metrics, outcome: Metrics, delta: {costUsd: number|null, durationMs: number|null}}}
 */
export function compareMetrics(baseline, outcome) {
  let difference = key => Number.isFinite(baseline[key]) && Number.isFinite(outcome[key])
    ? outcome[key] - baseline[key] : null;
  return {
    baseline,
    outcome,
    delta: { costUsd: difference('costUsd'), durationMs: difference('durationMs') },
  };
}

