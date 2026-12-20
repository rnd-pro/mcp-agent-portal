import { observeEvidence } from '../observe/evidence.js';
import { cardMetrics, compareMetrics } from '../observe/metrics.js';
import { recentSignals } from '../observe/stream.js';

const MAX_ITEMS = 20;
const CLASSIFICATIONS = new Set([
  'positive', 'review_finding', 'environment', 'model_limitation', 'justified_return', 'unclassified',
]);
const CONFIDENCE = new Set(['low', 'medium', 'high']);
const SOURCES = new Set(['run', 'independent_audit', 'route_check', 'return']);

function identifier(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value) ? value : null;
}

function observationView(item) {
  return {
    id: identifier(item.id), projectId: identifier(item.projectId), cardId: identifier(item.cardId),
    taskId: identifier(item.taskId), taskNumber: identifier(item.taskNumber),
    runId: identifier(item.runId), revision: item.revision,
    classification: item.classification, confidence: item.confidence,
    evidence: (item.evidence ?? []).filter(entry => SOURCES.has(entry.source)).map(entry => ({
      source: entry.source, id: identifier(entry.id),
    })),
    reflection: item.reflection && !item.reflection.unavailable
      ? { revision: identifier(item.reflection.revision) } : null,
  };
}

function metricsView(metrics) {
  let number = value => Number.isFinite(value) && value >= 0 ? value : null;
  return {
    runCount: number(metrics?.runCount), costUsd: number(metrics?.costUsd),
    durationMs: number(metrics?.durationMs),
    review: ['approved', 'changes_requested'].includes(metrics?.review) ? metrics.review : null,
  };
}

/**
 * Project a bounded, current diagnostic snapshot for the local owner of MAIN.
 * The caller must enforce the local owner gate. No report text enters chat or prompts.
 * @param {import('../state-graph.js').StateGraph} graph
 * @param {string} chatId server-resolved MAIN chat identifier
 * @returns {object|null} null when MAIN or the session is unavailable
 */
export function mainDiagnosticContext(graph, chatId) {
  let main = graph.get('orchestrationMain');
  if (!chatId || main?.chatId !== chatId || !graph.getChat(chatId)) return null;
  let state = graph.get('observeDiagnostics');
  let session = state?.session;
  if (!session || !Number.isFinite(session.expiresAt) || !['observe', 'improve'].includes(session.mode)) return null;
  let active = session.status === 'active' && Date.now() < session.expiresAt;
  let projects = new Set((session.projectIds ?? []).filter(id => identifier(id)
    && graph.get('projects/' + id)));
  let observations = [];
  for (let item of (session.observations ?? []).slice(-MAX_ITEMS)) {
    if (!projects.has(item.projectId) || !CLASSIFICATIONS.has(item.classification)
      || !CONFIDENCE.has(item.confidence)) continue;
    let fresh = observeEvidence(graph, item, session.signals);
    if (!fresh || fresh.id !== item.id) continue;
    observations.push(observationView({ ...fresh, reflection: item.reflection }));
  }
  let outcomes = Object.values(state.receipts ?? {}).filter(receipt => receipt.sessionId === session.id
    && projects.has(receipt.projectId) && receipt.status === 'submitted')
    .slice(-MAX_ITEMS).flatMap(receipt => {
      let card = graph.get('workflowCards/' + identifier(receipt.cardId));
      if (!card || card.projectId !== receipt.projectId
        || card.metadata?.observation?.id !== receipt.observationId || !receipt.baseline) return [];
      return [{
        observationId: receipt.observationId, cardId: card.id,
        comparison: compareMetrics(metricsView(receipt.baseline), metricsView(cardMetrics(graph, card.id))),
      }];
    });
  return {
    sessionId: identifier(session.id), mode: session.mode, expiresAt: session.expiresAt, active,
    projectIds: [...projects], observations, outcomes,
    signals: active ? recentSignals(graph, session).filter(item => projects.has(item.projectId))
      .map(item => ({
        signal: item.signal, projectId: identifier(item.projectId), cardId: identifier(item.cardId),
        runId: identifier(item.runId), taskId: identifier(item.taskId), taskNumber: identifier(item.taskNumber),
        revision: Number.isSafeInteger(item.revision) ? item.revision : null,
      })) : [],
  };
}
