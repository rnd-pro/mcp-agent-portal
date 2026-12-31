// The deterministic fold of journal events into a compact orchestration checkpoint. Folding the unseen
// events of a valid checkpoint gives the same result as folding the whole journal, so a replay is
// harmless and a stale checkpoint is rebuilt by folding from the start. The checkpoint is a summary for
// the next turn's context: it grants no permission and is no record that a side effect happened.
import crypto from 'node:crypto';

import { eventRecords, journalEventId } from './orchestration-journal.js';

// A new version rebuilds every stored checkpoint from the journal: v3 stopped counting refused transitions.
export const CHECKPOINT_SCHEMA = 'orchestration-checkpoint/v3';
export const MAIN_SCOPE = 'main';

const INACTIVE_DECISIONS_KEPT = 20;
const CLOSED_CHAINS_KEPT = 30;
const ARTIFACTS_KEPT = 20;
const TERMINAL_RUN_STATUSES = new Set(['completed', 'error', 'failed', 'cancelled', 'stopped']);
const CHAIN_STATUS_BY_INTAKE = {
  cancellation: 'cancelled',
  completion: 'completed',
  reassignment: 'released',
};

/**
 * @typedef {object} FoldContext
 * @property {string} scope MAIN_SCOPE or a project orchestrator key
 * @property {(cardId: string) => object|null} card
 * @property {(runId: string) => object|null} run
 * @property {(boardId: string, columnId: string|null) => 'done'|'rejected'|'decision'|null} columnKind
 */

/**
 * @param {string} scope
 * @param {object} [identity]
 * @param {string|null} [identity.projectId]
 * @param {string} [identity.owner]
 * @returns {object}
 */
export function emptyCheckpoint(scope, { projectId = null, owner = 'orchestrator' } = {}) {
  return {
    schema: CHECKPOINT_SCHEMA,
    scope,
    projectId,
    owner,
    applied: {
      seq: 0,
      eventId: null,
      at: null,
      digest: '',
    },
    currentGoal: null,
    taskRevisions: {},
    decisions: [],
    commitments: [],
    dependencies: [],
    permissions: [],
    artifacts: [],
    pendingCallbacks: [],
    blockers: [],
    chains: {},
    nextSafeAction: null,
  };
}

/**
 * The rolling digest of the applied event ids: the checkpoint is valid for a journal whose first `seq`
 * scope events give the same digest.
 * @param {string} previous
 * @param {string} eventId
 * @returns {string}
 */
export function digestStep(previous, eventId) {
  return crypto.createHash('sha256').update(`${previous}\n${eventId}`).digest('hex').slice(0, 32);
}

function visibleToMain(card, context) {
  return card && (!card.parentCardId || context.card(card.parentCardId)?.metadata?.mainRequest);
}

function decisionScope(record) {
  return record.scope === 'project' ? 'project' : MAIN_SCOPE;
}

/**
 * Whether an event belongs to a scope: MAIN reads its own records and the root chains of every project;
 * a project reads everything about its cards except MAIN-only decisions.
 * @param {object} event
 * @param {FoldContext & {projectKeyOf: (card: object) => string}} context
 * @returns {boolean}
 */
export function eventInScope(event, context) {
  let card = event.cardId ? context.card(event.cardId) : null;
  let mainRecords = eventRecords(event, 'intake').length
    + eventRecords(event, 'delivery').length
    + eventRecords(event, 'dependency').length
    + eventRecords(event, 'decision').filter(record => decisionScope(record) === MAIN_SCOPE).length;
  // MAIN receives the direct project assignments it commissioned. Their internal
  // worker runs stay in the project; dependency closures still reach MAIN.
  if (context.scope === MAIN_SCOPE) return Boolean(mainRecords || visibleToMain(card, context) || closeKindOf(event, context));
  if (!card || context.projectKeyOf(card) !== context.scope) return false;
  // An event of MAIN decisions only stays out; an intake that carries MAIN decisions as well is the
  // project's too (its task, revision and goal), and the fold skips the MAIN decisions in it.
  let decisions = eventRecords(event, 'decision');
  let onlyMainDecisions = decisions.length > 0
    && decisions.length === (event.sideEffects ?? []).length
    && decisions.every(record => decisionScope(record) === MAIN_SCOPE);
  return !onlyMainDecisions;
}

// The column an event left its card in. A refused or waiting transition names its target too, but moved nothing.
function reachedColumn(event) {
  return event.status === 'accepted' ? event.toColumnId : null;
}

function closeKindOf(event, context) {
  let columnId = reachedColumn(event);
  let kind = columnId ? context.columnKind(event.boardId, columnId) : null;
  return kind === 'done' || kind === 'rejected' ? kind : null;
}

// A rejected task ends the link without a result; when it is reopened and done later, the link is resolved.
function endDependency(dependency, kind, event) {
  if (dependency.status === 'open' || (dependency.status === 'rejected' && kind === 'done')) {
    dependency.status = kind === 'done' ? 'resolved' : 'rejected';
    dependency.resolvedBy = `journal:${event.id}`;
  }
}

function endDependenciesOn(checkpoint, cardId, kind, event) {
  for (let dependency of checkpoint.dependencies) {
    if (dependency.to.cardId === cardId) endDependency(dependency, kind, event);
  }
}

function chainOf(checkpoint, event, context) {
  let cardId = event.cardId;
  if (!cardId) return null;
  let card = context.card(cardId);
  if (context.scope === MAIN_SCOPE && card && !visibleToMain(card, context)) return null;
  checkpoint.chains[cardId] ??= {
    cardId,
    boardId: event.boardId,
    title: card?.title ?? null,
    projectId: card?.projectId ?? null,
    // Task id and revision come from intake records only, so a fold does not depend on when it runs.
    taskId: null,
    revision: null,
    column: null,
    status: 'open',
    lastResult: null,
    lastEventId: null,
  };
  let chain = checkpoint.chains[cardId];
  chain.lastEventId = event.id;
  return chain;
}

function addDecision(checkpoint, event, record) {
  let at = event.createdAt;
  for (let decision of checkpoint.decisions) {
    if (decision.active && decision.key === record.key) {
      decision.active = false;
      decision.supersededBy = event.id;
    }
  }
  checkpoint.decisions.push({
    id: event.id,
    key: record.key,
    text: record.text,
    reason: record.reason ?? null,
    sources: [...(record.sources ?? []), `journal:${event.id}`],
    taskId: record.taskId ?? null,
    revision: record.revision ?? null,
    active: true,
    supersededBy: null,
    at,
  });
  for (let reference of record.permissions ?? []) {
    if (!checkpoint.permissions.includes(reference)) checkpoint.permissions.push(reference);
  }
}

function setCommitment(checkpoint, key, value) {
  let index = checkpoint.commitments.findIndex(item => item.key === key);
  if (index === -1) checkpoint.commitments.push({ key, ...value });
  else checkpoint.commitments[index] = { ...checkpoint.commitments[index], ...value };
}

function foldIntake(checkpoint, event, record, context) {
  checkpoint.taskRevisions[record.taskId] = {
    revision: record.revision,
    fingerprint: record.fingerprint,
    cardId: event.cardId,
    sourceId: record.sourceId ?? null,
    rowKey: record.rowKey ?? null,
  };
  let chain = chainOf(checkpoint, event, context);
  if (chain) {
    chain.taskId = record.taskId;
    chain.revision = record.revision;
    chain.title = record.title ?? chain.title;
    if (record.kind === 'handoff_cancelled' && chain.status === 'released') chain.status = 'open';
    if (record.kind === 'resume' || record.kind === 'handoff_cancelled') resumeChain(chain);
    else if (record.kind === 'pause') {
      if (chain.status !== 'done' && chain.status !== 'rejected') chain.status = 'paused';
    } else if (CHAIN_STATUS_BY_INTAKE[record.kind]) chain.status = CHAIN_STATUS_BY_INTAKE[record.kind];
  }
  if (record.kind === 'ready' || record.kind === 'requirement_change') {
    checkpoint.currentGoal = `${record.taskId} revision ${record.revision}: ${record.title ?? event.cardId}`;
  }
  if (record.kind === 'ready') {
    setCommitment(checkpoint, `deliver:${record.taskId}`, {
      text: `Return the verified result of ${record.taskId} to tracker row ${record.rowKey ?? '?'} of ${record.sourceId ?? 'the source'}`,
      taskId: record.taskId,
      cardId: event.cardId,
      status: 'open',
      source: `journal:${event.id}`,
    });
  }
  if (record.kind === 'handoff_cancelled') {
    setCommitment(checkpoint, `deliver:${record.taskId}`, {
      status: 'open',
    });
  }
  if (record.kind === 'cancellation' || record.kind === 'reassignment' || record.kind === 'completion') {
    setCommitment(checkpoint, `deliver:${record.taskId}`, {
      status: record.kind === 'cancellation' ? 'cancelled'
        : record.kind === 'completion' ? 'completed'
          : 'released',
      closedBy: `journal:${event.id}`,
    });
  }
}

// A dependency is `depends_on` (the dependent waits for it), `related` (a reference) or `required_by`
// (the counterpart of a cross-project `depends_on`: work in another project waits for this card). MAIN
// records a cross-project link once more on the other card as a counterpart, so the other project
// learns it; MAIN itself keeps only the original. A later record of the same pair completes an endpoint
// that was not a card yet, and with `resolved` or `rejected` it closes the link; that is how a project learns
// that work in another project finished or was rejected.
const DEPENDENCY_RELATIONS = new Set(['depends_on', 'related', 'required_by']);

/**
 * The journal id of the record with which MAIN tells a card that its link ended.
 * @param {string} key of the dependency
 * @param {string} status
 * @returns {string}
 */
export function endedLinkId(key, status) {
  return journalEventId('dependency', `${key}:${status}`);
}

function isEndedLinkRecord(event, key) {
  return ['resolved', 'rejected', 'resolved:after-reopen', 'rejected:after-reopen'].some(status => event.id === endedLinkId(key, status));
}

function foldDependency(checkpoint, event, record, context) {
  if (record.counterpart && context.scope === MAIN_SCOPE) return;
  let key = `${record.from.taskId ?? record.from.cardId}->${record.to.taskId ?? record.to.cardId}`;
  let existing = checkpoint.dependencies.find(item => item.key === key);
  if (existing) {
    if (!existing.to.cardId && record.to.cardId) {
      existing.to = record.to;
      existing.crossProject = Boolean(record.crossProject);
    }
    // MAIN sees every card close, so its own report of an end is no evidence for it.
    if (context.scope === MAIN_SCOPE && isEndedLinkRecord(event, key)) return;
    if (record.reopened) {
      existing.status = 'open';
      delete existing.resolvedBy;
    }
    if (record.resolved || record.rejected) endDependency(existing, record.resolved ? 'done' : 'rejected', event);
    return;
  }
  checkpoint.dependencies.push({
    key,
    from: record.from,
    to: record.to,
    relation: DEPENDENCY_RELATIONS.has(record.relation) ? record.relation : 'depends_on',
    crossProject: Boolean(record.crossProject),
    ...(record.counterpart ? { counterpart: true } : {}),
    status: record.resolved ? 'resolved' : record.rejected ? 'rejected' : 'open',
    source: `journal:${event.id}`,
  });
}

function foldDelivery(checkpoint, event, record) {
  setCommitment(checkpoint, `deliver:${record.taskId}`, {
    status: 'done',
    closedBy: `journal:${event.id}`,
    revision: record.revision,
  });
  checkpoint.artifacts.push({
    cardId: event.cardId,
    taskId: record.taskId,
    revision: record.revision,
    text: record.output ?? record.state,
    source: `journal:${event.id}`,
  });
}

function clearBlockers(checkpoint, cardId) {
  checkpoint.blockers = checkpoint.blockers.filter(blocker => blocker.cardId !== cardId);
}

function closeChain(checkpoint, chain, kind, event) {
  chain.status = kind;
  clearBlockers(checkpoint, chain.cardId);
  endDependenciesOn(checkpoint, chain.cardId, kind, event);
  if (kind === 'done') {
    checkpoint.artifacts.push({
      cardId: chain.cardId,
      taskId: chain.taskId,
      revision: chain.revision,
      text: chain.lastResult ? `run ${chain.lastResult.runId} ${chain.lastResult.status}` : 'closed',
      source: `journal:${event.id}`,
    });
  }
}

// A pause ends for a card when a run starts that is not the paused one, or when a run ends with no control action
// (for example a suspended run the reconcile stopped). Journals written before resume events existed rely on this.
function resumeChain(chain) {
  if (chain.status === 'paused') chain.status = 'open';
  chain.pausedRunIds = [];
}

function foldBoardEvent(checkpoint, event, context) {
  let chain = chainOf(checkpoint, event, context);
  if (!chain) {
    let closed = closeKindOf(event, context);
    if (event.cardId && closed) endDependenciesOn(checkpoint, event.cardId, closed, event);
    return;
  }
  let columnId = reachedColumn(event);
  if (columnId) chain.column = columnId;
  for (let effect of eventRecords(event, 'delegate_task')) {
    if (effect.status !== 'started' || !effect.runId) continue;
    if ((chain.pausedRunIds ?? []).includes(effect.runId)) continue;
    resumeChain(chain);
    checkpoint.pendingCallbacks = checkpoint.pendingCallbacks.filter(item => item.runId !== effect.runId);
    checkpoint.pendingCallbacks.push({
      runId: effect.runId,
      cardId: event.cardId,
      taskId: effect.taskId ?? null,
      since: event.createdAt,
      source: `journal:${event.id}`,
    });
    clearBlockers(checkpoint, event.cardId);
  }
  for (let effect of eventRecords(event, 'runtime_reconcile')) {
    if (effect.control === 'pause') {
      checkpoint.pendingCallbacks = checkpoint.pendingCallbacks.filter(item => item.runId !== effect.runId);
      if (effect.runId) chain.pausedRunIds = [...new Set([...(chain.pausedRunIds ?? []), effect.runId])];
      if (chain.status !== 'done' && chain.status !== 'rejected') chain.status = 'paused';
      continue;
    }
    if (effect.control === 'resume') {
      resumeChain(chain);
      if (effect.runId && effect.status === 'running') {
        checkpoint.pendingCallbacks = checkpoint.pendingCallbacks.filter(item => item.runId !== effect.runId);
        checkpoint.pendingCallbacks.push({
          runId: effect.runId,
          cardId: event.cardId,
          taskId: effect.taskIds?.[0] ?? null,
          since: event.createdAt,
          source: `journal:${event.id}`,
        });
      }
      continue;
    }
    if (!TERMINAL_RUN_STATUSES.has(effect.status)) continue;
    if (!effect.control) resumeChain(chain);
    checkpoint.pendingCallbacks = checkpoint.pendingCallbacks.filter(item => item.runId !== effect.runId);
    chain.lastResult = {
      runId: effect.runId,
      status: effect.fenced ? 'fenced' : effect.status,
      ...(effect.fenced ? { fenced: effect.fenced } : {}),
      source: `journal:${event.id}`,
    };
    let stage = context.run(effect.runId)?.routing?.stage ?? null;
    let handoff = !effect.fenced && stage === 'orchestrate' && effect.status === 'completed' && context.scope !== MAIN_SCOPE;
    if (handoff) {
      addDecision(checkpoint, event, {
        key: `plan:${event.cardId}`,
        text: `Plan of run ${effect.runId} handed to execution (card metadata.plan)`,
        reason: 'orchestrate turn completed',
        scope: 'project',
      });
    }
  }
  if (event.eventType === 'escalation') {
    checkpoint.blockers = checkpoint.blockers.filter(blocker => blocker.cardId !== event.cardId);
    checkpoint.blockers.push({
      cardId: event.cardId,
      detail: event.reason,
      source: `journal:${event.id}`,
      at: event.createdAt,
    });
  }
  let kind = columnId ? context.columnKind(event.boardId, columnId) : null;
  if (kind === 'done' || kind === 'rejected') closeChain(checkpoint, chain, kind, event);
  else if (columnId && event.fromColumnId !== columnId && kind !== 'decision' && event.eventType !== 'escalation') {
    if (chain.status === 'done' || chain.status === 'rejected') chain.status = 'open';
    clearBlockers(checkpoint, event.cardId);
  }
}

/**
 * Fold one in-scope event into the checkpoint (mutates and returns it).
 * @param {object} checkpoint
 * @param {object} event
 * @param {FoldContext} context
 * @returns {object}
 */
export function foldEvent(checkpoint, event, context) {
  for (let record of eventRecords(event, 'intake')) foldIntake(checkpoint, event, record, context);
  for (let record of eventRecords(event, 'decision')) {
    if (context.scope === MAIN_SCOPE || decisionScope(record) === 'project') addDecision(checkpoint, event, record);
  }
  for (let record of eventRecords(event, 'dependency')) foldDependency(checkpoint, event, record, context);
  for (let record of eventRecords(event, 'delivery')) foldDelivery(checkpoint, event, record);
  foldBoardEvent(checkpoint, event, context);
  checkpoint.applied = {
    seq: checkpoint.applied.seq + 1,
    eventId: event.id,
    at: event.createdAt,
    digest: digestStep(checkpoint.applied.digest, event.id),
  };
  // Bounded after every event, so folding in steps and folding at once give the same checkpoint.
  return compactCheckpoint(checkpoint);
}

/**
 * Bound the summary: active decisions, open work and the newest closed detail stay; older closed detail
 * remains in the journal and the board, linked from what is kept.
 * @param {object} checkpoint
 * @returns {object}
 */
function compactCheckpoint(checkpoint) {
  let inactive = checkpoint.decisions.filter(decision => !decision.active);
  let droppedInactive = new Set(inactive.slice(0, Math.max(0, inactive.length - INACTIVE_DECISIONS_KEPT)).map(item => item.id));
  checkpoint.decisions = checkpoint.decisions.filter(decision => !droppedInactive.has(decision.id));
  let closed = Object.values(checkpoint.chains).filter(chain => !['open', 'paused'].includes(chain.status));
  for (let chain of closed.slice(0, Math.max(0, closed.length - CLOSED_CHAINS_KEPT))) delete checkpoint.chains[chain.cardId];
  checkpoint.artifacts = checkpoint.artifacts.slice(-ARTIFACTS_KEPT);
  let settled = checkpoint.commitments.filter(item => item.status !== 'open');
  let droppedSettled = new Set(settled.slice(0, Math.max(0, settled.length - CLOSED_CHAINS_KEPT)).map(item => item.key));
  checkpoint.commitments = checkpoint.commitments.filter(item => !droppedSettled.has(item.key));
  checkpoint.nextSafeAction = nextSafeAction(checkpoint);
  return checkpoint;
}

/**
 * The next action that is safe from the checkpoint alone: waiting or verifying, never a side effect.
 * @param {object} checkpoint
 * @returns {{kind: string, text: string, cardId?: string}}
 */
export function nextSafeAction(checkpoint) {
  let blocker = checkpoint.blockers[0];
  if (blocker) {
    return {
      kind: 'await_decision',
      cardId: blocker.cardId,
      text: `Wait for the owner's decision on ${blocker.cardId}: ${blocker.detail ?? 'see the card'}`,
    };
  }
  let callback = checkpoint.pendingCallbacks[0];
  if (callback) {
    return {
      kind: 'await_callback',
      cardId: callback.cardId,
      text: `Wait for run ${callback.runId} of ${callback.cardId} to report; do not start it again`,
    };
  }
  let dependency = checkpoint.dependencies.find(item => item.status === 'open' && item.relation === 'depends_on');
  if (dependency) {
    return {
      kind: 'await_dependency',
      cardId: dependency.from.cardId,
      text: `Hold ${dependency.from.taskId ?? dependency.from.cardId} until ${dependency.to.taskId ?? dependency.to.cardId} (project ${dependency.to.projectId ?? '?'}) is done`,
    };
  }
  let open = Object.values(checkpoint.chains).find(chain => chain.status === 'open');
  if (open) {
    return {
      kind: 'verify_chain',
      cardId: open.cardId,
      text: `Check card ${open.cardId} on the board (column ${open.column ?? '?'}, revision ${open.revision ?? '-'}) before acting`,
    };
  }
  let paused = Object.values(checkpoint.chains).find(chain => chain.status === 'paused');
  if (paused) {
    return {
      kind: 'paused',
      cardId: paused.cardId,
      text: `Card ${paused.cardId} is paused; it continues after the pause is lifted; do not start it`,
    };
  }
  let commitment = checkpoint.commitments.find(item => item.status === 'open');
  if (commitment) {
    return {
      kind: 'verify_delivery',
      cardId: commitment.cardId,
      text: `Verify the current revision, then ${commitment.text}`,
    };
  }
  return {
    kind: 'idle',
    text: 'Nothing open: wait for the next tracker event',
  };
}
