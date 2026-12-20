import crypto from 'node:crypto';
import { reviewVerdict, scopeRevision } from '../owner-controls/independent-audit.js';
import { compactRedacted } from '../chat-events/redaction.js';
import { latestCompletedExecution } from '../owner-controls/audit-evidence.js';

/**
 * @typedef {import('../state-graph.js').StateGraph} StateGraph
 * @typedef {{projectId: string, cardId: string, runId: string, revision: number}} Selection
 * @typedef {{source: string, id: string, status?: string, stage?: string|null,
 *   artifactRevision?: string, scopeRevision?: string, findingsHash?: string}} Evidence
 * @typedef {{id: string, projectId: string, cardId: string, runId: string, taskId: string,
 *   taskNumber: string|null, revision: number, classification: string, confidence: string,
 *   evidence: Evidence[], summary: string, reflection: object|null,
 *   metrics: {costUsd: number|null, durationMs: number|null, review: string|null}}} Observation
 */

/**
 * @param {string} value
 * @returns {string}
 */
export function fingerprint(value) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 32);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function observeKey(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)
    && !['constructor', 'prototype'].includes(value);
}

function revisionOf(card) {
  return card.metadata?.tracker?.workRevision ?? card.metadata?.tracker?.revision ?? card.version ?? null;
}

function stageOf(run) {
  return run.roleRouting?.stage ?? run.routing?.stage ?? null;
}

/**
 * @param {{metadata?: {tracker?: {taskNumber?: string}}}} card
 * @returns {string|null}
 */
export function trackerTaskNumber(card) {
  let value = card?.metadata?.tracker?.taskNumber;
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value) ? value : null;
}

/**
 * @param {{id: string, metadata?: {rootCardId?: string, observation?: {id?: string}}}} card
 * @returns {boolean}
 */
export function isDiagnosticCard(card) {
  return Boolean(card && (String(card.id).startsWith('observe-')
    || String(card.metadata?.rootCardId).startsWith('observe-') || card.metadata?.observation?.id));
}

/**
 * Reject reviewers known to have worked on or owned the card.
 * @param {{metadata?: {executedBy?: string[], executedByAgents?: string[]}, assignedAgent?: string}} card
 * @param {Array<{routing?: {role?: string}, roleRouting?: {agent?: string}, leaseOwner?: string}>} runs
 * @param {string} reviewer
 * @returns {boolean}
 */
export function hasIndependentReviewer(card, runs, reviewer) {
  if (typeof reviewer !== 'string' || !reviewer) return false;
  let workers = [
    ...(card.metadata?.executedByAgents ?? []),
    ...(card.metadata?.executedBy ?? []),
    card.assignedAgent,
    ...runs.flatMap(run => [run.routing?.role, run.roleRouting?.agent, run.leaseOwner]),
  ];
  return !workers.includes(reviewer);
}

function boundAudit(graph, card, run) {
  let audit = card.metadata?.independentAudit;
  let artifact = run.verification?.artifactRevision;
  if (!audit?.completedAt || !observeKey(audit.id) || !audit.reviewer || !audit.taskId || audit.readOnly !== true
    || !artifact || audit.artifactRevision !== artifact || audit.scopeRevision !== scopeRevision(card)
    || reviewVerdict(audit.findings) !== audit.status) return null;
  let runs = Object.values(graph.get('workflowRuns') ?? {}).filter(item => item.cardId === card.id);
  if (!hasIndependentReviewer(card, runs, audit.reviewer)) return null;
  if (latestCompletedExecution(runs)?.id !== run.id) return null;
  return ['approved', 'changes_requested'].includes(audit.status) ? audit : null;
}

/**
 * Project a stored run and its current card into a diagnostic observation.
 * @param {StateGraph} graph
 * @param {Selection} selection
 * @param {string[]} signals
 * @returns {Observation|null}
 */
export function observeEvidence(graph, selection, signals) {
  let { projectId, cardId, runId, revision } = selection;
  let card = graph.get('workflowCards/' + cardId);
  let run = graph.get('workflowRuns/' + runId);
  if (!card || !run || card.projectId !== projectId || run.cardId !== cardId
    || isDiagnosticCard(card) || !run.taskIds?.length) return null;
  if (revisionOf(card) !== revision || (run.inputRevision != null && run.inputRevision !== revision)) return null;
  let taskId = run.taskIds[0];
  if (!observeKey(taskId)) return null;
  let task = graph.get('tasks/' + taskId);
  if (task?.projectId && task.projectId !== projectId) return null;

  let returns = signals.includes('returns') ? (card.metadata?.returns ?? [])
    .filter(item => item.runId === runId && (!item.taskId || item.taskId === taskId)) : [];
  let audit = signals.includes('runs') ? boundAudit(graph, card, run) : null;
  let evidence = [];
  let classification = 'unclassified';
  let confidence = 'low';
  let summary = 'Recorded evidence is insufficient to classify this run.';
  if (signals.includes('runs')) {
    evidence.push({ source: 'run', id: runId, status: run.status, stage: stageOf(run) });
    if (audit) {
      evidence.push({
        source: 'independent_audit', id: audit.id, status: audit.status,
        artifactRevision: audit.artifactRevision, scopeRevision: audit.scopeRevision,
        findingsHash: fingerprint(audit.findings),
      });
      classification = audit.status === 'approved' ? 'positive' : 'review_finding';
      confidence = 'high';
      summary = audit.status === 'approved'
        ? 'Independent review approved the bound artifact.'
        : 'Independent review requested changes to the bound artifact.';
    } else if (run.lostReason) {
      classification = 'environment';
      confidence = 'medium';
      summary = 'The run ended with a recorded worker liveness constraint.';
    } else if (task?.routeCheck?.action === 'stop') {
      classification = 'model_limitation';
      confidence = 'medium';
      summary = 'The requested model route was not satisfied.';
      evidence.push({ source: 'route_check', id: taskId, status: 'stop' });
    }
  }
  if (returns.length) {
    let item = returns.at(-1);
    evidence.push({ source: 'return', id: item.eventId ?? item.correlationId, status: item.kind });
    if (classification === 'unclassified' && item.needsResponse) {
      classification = 'justified_return';
      confidence = 'medium';
      summary = 'The return requests a decision or permission.';
    }
  }
  let identity = JSON.stringify([
    projectId, cardId, taskId, trackerTaskNumber(card), runId, revision, scopeRevision(card),
    run.verification?.artifactRevision ?? null, evidence, classification,
  ]);
  return {
    id: 'obs-' + fingerprint(identity), projectId, cardId, runId, taskId,
    taskNumber: trackerTaskNumber(card), revision,
    classification, confidence, evidence, summary, reflection: null,
    metrics: {
      costUsd: Number.isFinite(run.cost) ? run.cost : null,
      durationMs: Number.isFinite(run.completedAt) && Number.isFinite(run.startedAt)
        ? Math.max(0, run.completedAt - run.startedAt) : null,
      review: audit?.status ?? null,
    },
  };
}

/**
 * @param {string} text
 * @returns {string}
 */
export function reflectionExcerpt(text) {
  return compactRedacted(text, 2000);
}
