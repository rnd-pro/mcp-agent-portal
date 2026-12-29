// Runs an independent audit: starts the read-only reviewer session through the delegation path (Agent
// Pool admits it like any other run) and reads its verdict when the task ends, returning the findings to
// the initiator. When the scope or the artifacts change after the reviewed revisions, the audit is recorded
// as stale with the reason and the orchestrator is woken; no review starts by itself. A new audit is
// requested by the orchestrator or the owner.
import { appendJournalEvent, journalEventId } from '../orchestration/orchestration-journal.js';
import { chooseReviewer, independentAuditOf, reviewVerdict, reviewerPrompt, scopeRevision } from './independent-audit.js';
import { auditEvidence } from './audit-evidence.js';
import { boundedAnswer } from '../run-answer-turns.js';

const ENDED_TASK_STATUSES = new Set([
  'completed',
  'done',
  'failed',
  'error',
  'cancelled',
  'canceled',
  'stopped',
  'finished',
  'timeout',
  'lost',
]);
const FINDINGS_LIMIT = 4000;

/**
 * @param {object} options
 * @param {object} options.service
 * @param {object} options.stateGraph
 * @param {import('./owner-controls.js').OwnerControlDeps} options.deps
 * @param {() => number} options.now
 */
export function createAuditRunner({ service, stateGraph, deps, now }) {
  function executedAgents(card) {
    return [
      ...(card.metadata?.executedByAgents ?? []),
      ...(card.metadata?.executedBy ?? []),
    ];
  }

  /**
   * @param {object} state
   * @returns {string|null} the reviewer an audit of this card would use
   */
  function reviewerFor(state) {
    return chooseReviewer(deps.auditAgents(state.board), [
      ...executedAgents(state.card),
      ...state.runs.map(run => run.routing?.role ?? run.leaseOwner),
      state.card.assignedAgent,
    ]);
  }

  function journal(card, audit, outcome) {
    appendJournalEvent(stateGraph, {
      id: journalEventId('audit', `${card.id}:${audit.id}:${outcome}`),
      eventType: 'owner_command',
      boardId: card.boardId,
      cardId: card.id,
      reason: `Independent audit ${audit.id}: ${outcome}.`,
      actor: 'workflow-board',
      at: now(),
      records: [
        {
          type: 'independent_audit',
          auditId: audit.id,
          outcome,
          reviewer: audit.reviewer,
          artifactRevision: audit.artifactRevision,
          scopeRevision: audit.scopeRevision,
        },
      ],
    }, 'owner-controls');
  }

  /**
   * Pin the revisions and start the reviewer.
   * @param {object} state
   * @param {{reason?: string|null, requestedBy: string, previous?: object|null}} request
   * @param {object} context
   * @returns {Promise<object>} the audit record
   */
  async function start(state, request, context) {
    let card = service.getCard(state.card.id);
    let revision = await deps.artifactRevision(card);
    let previous = request.previous ?? null;
    let audit = {
      id: `audit-${card.id}-${now()}`,
      status: 'pending',
      requestedBy: request.requestedBy,
      requestedAt: now(),
      reason: request.reason ?? previous?.reason ?? null,
      reviewer: reviewerFor(state),
      artifactRevision: revision?.key ?? null,
      commit: revision?.commit ?? null,
      scopeRevision: scopeRevision(card),
      acceptanceCriteria: card.acceptanceCriteria ?? [],
      attempts: (previous?.attempts ?? 0) + 1,
      supersedes: previous?.id ?? null,
      taskId: null,
      chatId: null,
      readOnly: true,
    };
    let started = await deps.delegateReview({
      card,
      agent: audit.reviewer,
      prompt: reviewerPrompt(card, audit, auditEvidence(
        state.runs, deps.checksOf?.(card.id), audit.artifactRevision, card.id, true, audit.scopeRevision,
      )),
      context,
    });
    audit = {
      ...audit,
      status: started.taskId ? 'running' : 'failed',
      taskId: started.taskId,
      chatId: started.chatId,
      routing: started.routing ?? null,
      error: started.error ?? null,
    };
    deps.writeCard(card.id, {
      metadata: {
        independentAudit: audit,
      },
    }, context);
    journal(card, audit, audit.status === 'running' ? 'started' : 'not_started');
    return audit;
  }

  async function changedSince(card, audit) {
    if (scopeRevision(card) !== audit.scopeRevision) return 'scope';
    let revision = await deps.artifactRevision(card);
    if ((revision?.key ?? null) !== audit.artifactRevision) return 'artifacts';
    return null;
  }

  /**
   * Post a note of the audit to the card: the orchestrator reads it as its return.
   * @param {object} card
   * @param {string} body
   * @param {object} context
   */
  function postAuditComment(card, body, context) {
    service.addCardComment({
      boardId: card.boardId,
      cardId: card.id,
      body,
    }, context);
  }

  function returnFindings(card, audit, findings, context) {
    let verdict = audit.status === 'approved' ? 'approved' : 'changes requested';
    postAuditComment(card, [
      `Independent audit for ${audit.requestedBy}: ${verdict} (reviewer ${audit.reviewer}, artifacts ${audit.artifactRevision ?? 'unknown'}, scope ${audit.scopeRevision}).`,
      '',
      findings.length > FINDINGS_LIMIT ? `${boundedAnswer(findings, FINDINGS_LIMIT)}...` : findings,
    ].join('\n'), context);
  }

  /**
   * Record the audit as stale, journal it and wake the orchestrator with the reason. Starts no review.
   * @param {object} card
   * @param {object} audit the audit as reviewed
   * @param {'scope'|'artifacts'} changed what changed after the reviewed revisions
   * @param {object} fields fields the stale record keeps, such as a verdict that does not count
   * @param {object} context
   * @returns {object} the stale record
   */
  function markStale(card, audit, changed, fields, context) {
    let stale = {
      ...audit,
      ...fields,
      status: 'stale',
      staleBecause: changed,
      staleAt: now(),
    };
    deps.writeCard(card.id, {
      metadata: {
        independentAudit: stale,
      },
    }, context);
    journal(card, stale, `stale_${changed}`);
    postAuditComment(card, `Independent audit for ${audit.requestedBy} is stale: the ${changed} changed after the reviewed revision (artifacts ${audit.artifactRevision ?? 'unknown'}, scope ${audit.scopeRevision}). No review was started; the orchestrator or the owner decides whether to request a new audit.`, context);
    return stale;
  }

  /**
   * End an audit without a verdict of its reviewer. It approves nothing, and a new audit can be requested.
   * @param {object} card
   * @param {object} audit
   * @param {string} error
   * @param {object} context
   * @returns {object} the failed record
   */
  function markFailed(card, audit, error, context) {
    let failed = {
      ...audit,
      status: 'failed',
      completedAt: now(),
      error,
    };
    deps.writeCard(card.id, {
      metadata: {
        independentAudit: failed,
      },
    }, context);
    journal(card, failed, 'failed');
    return failed;
  }

  /**
   * Move an audit forward: read the reviewer's verdict, or mark it stale after a change.
   * @param {object} state
   * @param {Map<string, object>} runtimeTasks
   * @param {object} context
   * @returns {Promise<object|null>} the updated audit, or null when nothing changed
   */
  async function advance(state, runtimeTasks, context) {
    let card = service.getCard(state.card.id);
    let audit = independentAuditOf(card);
    if (!audit || state.terminal) return null;
    if (audit.status === 'approved' || audit.status === 'changes_requested') {
      let changed = await changedSince(card, audit);
      return changed ? markStale(card, audit, changed, {}, context) : null;
    }
    if (audit.status !== 'running') return null;
    let task = runtimeTasks.get(audit.taskId);
    // The record exists before the audit names it, and it is removed only some time after the end of its task.
    if (!task) return markFailed(card, audit, 'the record of the review task is gone, and its verdict was not read', context);
    if (!ENDED_TASK_STATUSES.has(String(task?.status ?? ''))) return null;
    // An earlier Agent Pool settled a reviewer that still worked: only the final result carries its verdict.
    if (task.softTimeout === true && ['completed', 'done'].includes(String(task.status))) return null;
    let findings = deps.finalAnswerText([audit.taskId], runtimeTasks) ?? '';
    // The end is reported before the final answer is stored in the chat: wait for the answer.
    if (!findings && ['completed', 'done'].includes(String(task.status))) return null;
    // The reviewer may run checks but not change the work: a change of the artifacts during the review means the reviewed
    // revision is gone (another writer, or a broken guard). Either way the verdict does not count.
    let changed = await changedSince(card, audit);
    if (changed) return markStale(card, audit, changed, { findings: boundedAnswer(findings, FINDINGS_LIMIT) }, context);
    let verdict = reviewVerdict(findings);
    let settled = {
      ...audit,
      status: verdict ?? 'failed',
      completedAt: now(),
      findings: boundedAnswer(findings, FINDINGS_LIMIT),
      ...(verdict ? {} : { error: 'the reviewer reported no verdict' }),
    };
    deps.writeCard(card.id, {
      metadata: {
        independentAudit: settled,
      },
    }, context);
    journal(card, settled, settled.status);
    if (verdict) returnFindings(card, settled, findings, context);
    return settled;
  }

  return {
    reviewerFor,
    start,
    advance,
  };
}
