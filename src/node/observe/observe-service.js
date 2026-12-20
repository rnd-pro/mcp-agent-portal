import crypto from 'node:crypto';
import { getWorkflowBoardService } from '../workflow-board-service.js';
import { boardDelegationLimits } from '../workflow-delegation.js';
import { compactRedacted } from '../chat-events/redaction.js';
import { observeEvidence, observeKey, fingerprint } from './evidence.js';
import { cardMetrics, compareMetrics } from './metrics.js';
import { readReflection } from './reflections.js';
import { conflict, invalid, limit, missing } from './errors.js';

const ROOT = 'observeDiagnostics';
const MAX_DURATION_MS = 900_000;
const MAX_COST_USD = 5;
const MAX_OBSERVATIONS = 100;
const MAX_RECEIPTS = 5000;
const INSPECTIONS_PER_MINUTE = 30;
const MAX_REFLECTION_READS = 2;
const SIGNALS = ['runs', 'returns', 'reflections'];

function key(value) {
  if (!observeKey(value)) throw invalid('Invalid identifier.');
  return value;
}

function registered(graph, id) {
  let project = graph.get('projects/' + key(id));
  if (!project) throw missing('Registered project not found.');
  return { ...project, id };
}

function sessionView(session) {
  if (!session) return null;
  let status = session.status === 'active' && Date.now() >= session.expiresAt ? 'expired' : session.status;
  let remainingUsd = session.tasksCreated ? null : session.costUsd;
  return { ...session, status, remainingUsd, coordinator: 'MAIN' };
}

/**
 * Create the owner-operated diagnostic service. State is durable and private to the Portal.
 * @param {{graph: object, proxyManager?: object, projectRoot?: string}} options
 * @returns {object}
 */
export function createObserveService({ graph, proxyManager, projectRoot }) {
  let submitting = new Set();
  let reflectionReads = 0;
  let read = () => graph.get(ROOT) ?? {};
  let save = value => graph.commit([{ op: 'set', path: ROOT, value }], 'observe', { durable: true });

  function current(id, active = true) {
    let session = read().session;
    if (!session || session.id !== key(id)) throw missing('Diagnostic session not found.');
    if (active && (session.status !== 'active' || Date.now() >= session.expiresAt)) {
      throw conflict('Diagnostic session is not active.');
    }
    if (active) session.projectIds.forEach(projectId => registered(graph, projectId));
    return session;
  }

  function projectIn(session, id) {
    if (!session.projectIds.includes(key(id))) throw conflict('Project is outside this session.');
    return registered(graph, id);
  }

  function saveSession(session) {
    save({ ...read(), session });
  }

  async function scopedReflection(projectId) {
    if (reflectionReads >= MAX_REFLECTION_READS) throw limit('Reflection read limit reached.');
    reflectionReads++;
    let timer;
    try {
      let reading = readReflection(graph, projectId).finally(() => { reflectionReads--; });
      return await Promise.race([
        reading,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Reflection read timed out.')), 15_000);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function status() {
    let state = read();
    let session = sessionView(state.session);
    if (session) {
      session.observations = session.observations.filter(item => {
        if (!session.projectIds.includes(item.projectId)
          || !graph.get('projects/' + item.projectId)) return false;
        return observeEvidence(graph, item, session.signals)?.id === item.id;
      });
    }
    let receipts = Object.values(state.receipts ?? {}).filter(item => item.sessionId === session?.id
      && graph.get('projects/' + item.projectId)
      && graph.get('workflowCards/' + item.cardId)?.projectId === item.projectId
      && graph.get('workflowCards/' + item.cardId)?.metadata?.observation?.id === item.observationId);
    let outcomes = receipts.map(item => ({
      observationId: item.observationId,
      cardId: item.cardId,
      status: item.status,
      comparison: compareMetrics(item.baseline, cardMetrics(graph, item.cardId)),
    }));
    if (session?.tasksCreated && outcomes.length === 1) {
      let spent = outcomes[0].comparison.outcome.costUsd;
      if (Number.isFinite(spent)) session.remainingUsd = Math.max(0, session.costUsd - spent);
    }
    return { session, outcomes, limits: { durationMs: MAX_DURATION_MS, costUsd: MAX_COST_USD, tasks: 1 } };
  }

  function start(body) {
    let prior = sessionView(read().session);
    if (prior?.status === 'active') throw conflict('Stop the active session first.');
    let { mode, projectIds, signals, durationMs, costUsd, maxTasks } = body ?? {};
    if (!['observe', 'improve'].includes(mode) || !Array.isArray(projectIds)
      || !projectIds.length || projectIds.length > 20 || new Set(projectIds).size !== projectIds.length) {
      throw invalid('Choose a mode and up to 20 distinct registered projects.');
    }
    projectIds.forEach(id => registered(graph, id));
    if (!Array.isArray(signals) || !signals.length || signals.some(signal => !SIGNALS.includes(signal))
      || new Set(signals).size !== signals.length || (!signals.includes('runs') && !signals.includes('returns'))) {
      throw invalid('Select runs or returns and optional reflections.');
    }
    if (!Number.isSafeInteger(durationMs) || durationMs < 1000 || durationMs > MAX_DURATION_MS
      || !Number.isFinite(costUsd) || costUsd < 0 || costUsd > MAX_COST_USD
      || !Number.isSafeInteger(maxTasks) || maxTasks < 0 || maxTasks > 1
      || (mode === 'observe' && (maxTasks !== 0 || costUsd !== 0))
      || (mode === 'improve' && (maxTasks !== 1 || costUsd <= 0 || !signals.includes('runs')))) {
      throw invalid('Invalid duration, spend or task limits for this mode.');
    }
    let at = Date.now();
    let session = {
      id: 'obs-' + crypto.randomUUID(), mode, projectIds, signals, durationMs, costUsd, maxTasks,
      status: 'active', startedAt: at, expiresAt: at + durationMs, tasksCreated: 0, observations: [],
      inspectionCount: 0, windowAt: at, windowCount: 0,
    };
    saveSession(session);
    return sessionView(session);
  }

  function setStatus(id, next) {
    let session = current(id, false);
    if (next === 'active' && session.status !== 'stopped') throw conflict('Only stopped sessions can resume.');
    if (next === 'active' && Date.now() >= session.expiresAt) throw conflict('Session has expired.');
    let pending = Object.values(read().receipts ?? {})
      .some(item => item.sessionId === session.id && item.status === 'reserved');
    if (next === 'active' && session.mode === 'improve' && session.tasksCreated >= session.maxTasks && !pending) {
      throw limit('Task limit reached.');
    }
    if (next === 'stopped' && session.status === 'exhausted') return sessionView(session);
    session.status = next;
    saveSession(session);
    return sessionView(session);
  }

  async function inspect(body) {
    let session = current(body?.sessionId);
    let selection = {
      projectId: key(body.projectId), cardId: key(body.cardId), runId: key(body.runId), revision: body.revision,
    };
    let project = projectIn(session, selection.projectId);
    if (!Number.isSafeInteger(selection.revision) || selection.revision < 0) throw invalid('Invalid revision.');
    let observation = observeEvidence(graph, selection, session.signals);
    if (!observation) throw conflict('Run, task, project or revision does not match.');
    let at = Date.now();
    if (at - session.windowAt >= 60_000) {
      session.windowAt = at;
      session.windowCount = 0;
    }
    if (session.windowCount >= INSPECTIONS_PER_MINUTE || session.inspectionCount >= MAX_OBSERVATIONS) {
      throw limit('Inspection limit reached.');
    }
    if (session.signals.includes('reflections') && reflectionReads >= MAX_REFLECTION_READS) {
      throw limit('Reflection read limit reached.');
    }
    session.windowCount++;
    session.inspectionCount++;
    saveSession(session);
    let reflection = null;
    if (session.signals.includes('reflections')) {
      try {
        reflection = await scopedReflection(project.id);
      } catch {
        reflection = { unavailable: true };
      }
    }
    // An owner may stop or replace the session while a scoped document read is pending.
    session = current(session.id);
    projectIn(session, selection.projectId);
    let fresh = observeEvidence(graph, selection, session.signals);
    if (!fresh || fresh.id !== observation.id) throw conflict('Evidence changed during inspection.');
    let reference = reflection?.unavailable ? { unavailable: true }
      : reflection ? { path: reflection.path, id: reflection.id, revision: reflection.revision } : null;
    observation = { ...fresh, reflection: reference };
    let existing = session.observations.find(item => item.id === observation.id);
    if (!existing && session.observations.length >= MAX_OBSERVATIONS) throw limit('Observation limit reached.');
    session.observations = [...session.observations.filter(item => item.id !== observation.id), observation];
    saveSession(session);
    return { ...observation, reflection };
  }

  async function improve(body, principal) {
    if (principal?.kind !== 'human') throw conflict('An owner session is required.');
    if (body?.confirmDefect !== true) throw invalid('Explicit defect confirmation is required.');
    let session = current(body?.sessionId, false);
    if (session.mode !== 'improve') throw conflict('Improve mode is not enabled.');
    let observation = session.observations.find(item => item.id === key(body.observationId));
    if (!observation || observation.classification !== 'review_finding') {
      throw conflict('A current independent review finding is required.');
    }
    projectIn(session, observation.projectId);
    let state = read();
    let receipts = state.receipts ?? {};
    let receipt = receipts[observation.id];
    // A lost response can be recovered after the session has exhausted its task allowance.
    if (receipt?.status === 'submitted') return receipt;
    if (submitting.has(observation.id)) throw conflict('Submission is already in progress.');
    submitting.add(observation.id);
    try {
      if (receipt && receipt.sessionId !== session.id) throw conflict('Another session reserved this finding.');
      let cardId = 'observe-' + fingerprint(observation.id);
      let existing = graph.get('workflowCards/' + cardId);
      // Reconcile an accepted intake even when the response or session has since expired.
      if (!existing) {
        if (!receipt || session.status !== 'exhausted') current(session.id);
        else if (Date.now() >= session.expiresAt) throw conflict('Diagnostic session has expired.');
        let fresh = observeEvidence(graph, observation, session.signals);
        if (!fresh || fresh.id !== observation.id || fresh.classification !== 'review_finding') {
          throw conflict('The reviewed evidence is no longer current.');
        }
        if (observation.reflection?.id) {
          let reflection = await scopedReflection(observation.projectId);
          if (reflection.id !== observation.reflection.id
            || reflection.revision !== observation.reflection.revision) {
            throw conflict('The reflection changed after inspection.');
          }
        }
        state = read();
        session = current(session.id, false);
        projectIn(session, observation.projectId);
        let recorded = session.observations.find(item => item.id === observation.id);
        if (!recorded || JSON.stringify(recorded.reflection) !== JSON.stringify(observation.reflection)) {
          throw conflict('The inspected observation changed.');
        }
        if (!['active', 'exhausted'].includes(session.status) || Date.now() >= session.expiresAt) {
          throw conflict('Diagnostic session is not active.');
        }
        fresh = observeEvidence(graph, observation, session.signals);
        if (!fresh || fresh.id !== observation.id) throw conflict('The reviewed evidence is no longer current.');
        receipts = state.receipts ?? {};
        receipt = receipts[observation.id];
        if (!receipt && (session.status !== 'active' || session.tasksCreated >= session.maxTasks)) {
          throw limit('Task limit reached.');
        }
        if (!receipt && Object.keys(receipts).length >= MAX_RECEIPTS) throw limit('Submission ledger is full.');
        let original = graph.get('workflowCards/' + observation.cardId);
        let board = graph.get('workflowBoards/' + original.boardId);
        let entry = board?.columns?.find(column => column.entryPoint === true);
        if (!entry || !['classify', 'scope'].includes(entry.automation?.action)) {
          throw conflict('The board has no supported intake column.');
        }
        let cap = boardDelegationLimits(observation.projectId).maxSpendUsd;
        if (!Number.isFinite(cap) || cap <= 0 || cap > session.costUsd) {
          throw conflict('The project needs a recorded-spend limit within the authorized budget.');
        }
        let audit = original.metadata.independentAudit;
        let finding = compactRedacted(audit.findings, 2000)
          .replace(/https?:\/\/\S+|www\.\S+/gi, '[link removed]')
          .replace(/COMPLETION_PROOF\s*:\s*FAIL\b/i, '').trim();
        if (!finding) throw conflict('The independent review has no defect rationale.');
        if (!receipt) {
          receipt = {
            sessionId: session.id, projectId: observation.projectId, observationId: observation.id,
            cardId, status: 'reserved',
            baseline: cardMetrics(graph, observation.cardId, observation.revision),
          };
          session = { ...session, tasksCreated: session.tasksCreated + 1 };
          save({ ...state, session, receipts: { ...receipts, [observation.id]: receipt } });
        }
        let source = {
          projectId: observation.projectId, cardId: observation.cardId, runId: observation.runId,
          taskId: observation.taskId, taskNumber: observation.taskNumber,
          revision: observation.revision, auditId: audit.id,
          artifactRevision: audit.artifactRevision, scopeRevision: audit.scopeRevision,
          findingsHash: fresh.evidence.find(item => item.source === 'independent_audit').findingsHash,
        };
        let service = getWorkflowBoardService(proxyManager, { stateGraph: graph, projectRoot });
        let result = await service.createWorkItem({
          id: cardId, boardId: original.boardId, projectId: observation.projectId, columnId: entry.id,
          title: 'Address independent review findings for ' + observation.cardId,
          domain: original.domain, kind: 'task',
          body: `Review the independent audit ${audit.id} for card ${observation.cardId}, `
            + `run ${observation.runId}, task ${observation.taskId}, revision ${observation.revision}.\n\n`
            + 'The owner confirmed the requested changes as a defect. Resolve the cited findings '
            + 'through the project orchestrator and preserve independent review and release gates.',
          acceptanceCriteria: ['Resolve the confirmed findings or document a justified return.',
            'Obtain independent review of the resulting artifact.'],
          metadata: { observation: {
            id: observation.id, source, rationale: 'Owner confirmed a current independent changes request.',
            finding,
          } },
        }, { principal, proxyManager });
        if (result.ok === false || !result.card) throw conflict('Board intake did not accept the task.');
      } else if (!receipt || existing.projectId !== observation.projectId
        || existing.metadata?.observation?.id !== observation.id) {
        throw conflict('The reserved card identifier is already in use.');
      }
      let latest = read();
      receipt = { ...receipt, status: 'submitted' };
      let latestSession = latest.session;
      if (latestSession?.id === session.id && latestSession.status === 'active') {
        latestSession = { ...latestSession, status: 'exhausted' };
      }
      save({ ...latest, session: latestSession, receipts: { ...latest.receipts, [observation.id]: receipt } });
      return receipt;
    } finally {
      submitting.delete(observation.id);
    }
  }

  return { status, start, inspect, improve,
    stop: id => setStatus(id, 'stopped'), resume: id => setStatus(id, 'active'),
    current, projectIn };
}
