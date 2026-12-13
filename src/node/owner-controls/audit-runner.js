// Runs an independent audit: starts the read-only reviewer session through the delegation path (Agent
// Pool admits it like any other run), reads its verdict when the task ends, returns the findings to the
// initiator and starts a recheck when the scope or the artifacts changed since the reviewed revisions.
import { appendJournalEvent, journalEventId } from '../orchestration/orchestration-journal.js';
import { chooseReviewer, independentAuditOf, reviewVerdict, reviewerPrompt, scopeRevision } from './independent-audit.js';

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
      prompt: reviewerPrompt(card, audit),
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

  function returnFindings(card, audit, findings, context) {
    let verdict = audit.status === 'approved' ? 'approved' : 'changes requested';
    service.addCardComment({
      boardId: card.boardId,
      cardId: card.id,
      body: [
        `Independent audit for ${audit.requestedBy}: ${verdict} (reviewer ${audit.reviewer}, artifacts ${audit.artifactRevision ?? 'unknown'}, scope ${audit.scopeRevision}).`,
        '',
        findings.length > FINDINGS_LIMIT ? `${findings.slice(0, FINDINGS_LIMIT)}...` : findings,
      ].join('\n'),
    }, context);
  }

  /**
   * Move an audit forward: read the reviewer's verdict, or recheck after a change.
   * @param {object} state
   * @param {Map<string, object>} runtimeTasks
   * @param {object} context
   * @returns {Promise<object|null>} the updated audit, or null when nothing changed
   */
  async function advance(state, runtimeTasks, context) {
    let card = service.getCard(state.card.id);
    let audit = independentAuditOf(card);
    if (!audit || state.terminal) return null;
    let recheck = previous => start(state, {
      requestedBy: previous.requestedBy,
      previous,
    }, context);
    if (audit.status === 'stale') return recheck(audit);
    if (audit.status === 'approved' || audit.status === 'changes_requested') {
      let changed = await changedSince(card, audit);
      if (!changed) return null;
      let stale = {
        ...audit,
        status: 'stale',
        staleBecause: changed,
      };
      journal(card, stale, `stale_${changed}`);
      return recheck(stale);
    }
    if (audit.status !== 'running') return null;
    let task = runtimeTasks.get(audit.taskId);
    if (!ENDED_TASK_STATUSES.has(String(task?.status ?? ''))) return null;
    let findings = deps.finalAnswerText([audit.taskId], runtimeTasks) ?? '';
    // The end is reported before the final answer is stored in the chat: wait for the answer.
    if (!findings && ['completed', 'done'].includes(String(task.status))) return null;
    // The reviewer had read-only tools: a change of the artifacts during the review means the reviewed
    // revision is gone (another writer, or a broken guard). Either way the verdict does not count.
    let changed = await changedSince(card, audit);
    if (changed) {
      let stale = {
        ...audit,
        status: 'stale',
        staleBecause: changed,
        findings: findings.slice(0, FINDINGS_LIMIT),
      };
      journal(card, stale, `stale_${changed}`);
      return recheck(stale);
    }
    let verdict = reviewVerdict(findings);
    let settled = {
      ...audit,
      status: verdict ?? 'failed',
      completedAt: now(),
      findings: findings.slice(0, FINDINGS_LIMIT),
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
