import crypto from 'node:crypto';
import { CAP } from './server/principal.js';
import { git } from './git-command.js';
import { checkPassed, normalizeRecoveryFlags, normalizeWorkflowCardInput, normalizeWorkflowTransitionEvent } from '../iso/workflow-board.js';
import { isOrchestratorAgent } from './project-orchestrators.js';
import { auditRefusal, commitAuditOf, reviewedCommitMessage } from './workflow-commit-gate.js';
import { redeliveryFor } from './tracker-queue/redeliveries.js';
import { queueEntryDropOps } from './workflow-queue-drop.js';

/**
 * The explicit delivery operations of the workflow board: the guarded commit of a card's reviewed
 * worktree and the human close of delivered work. Service internals are injected through `deps`
 * (see cardDeliveryDeps in workflow-board-service.js), so this module never imports the service.
 *
 * @param {Record<string, any>} deps
 * @returns {{ completeCard: (args?: object, context?: object) => Promise<object>, commitCardForCard: (args?: object, context?: object) => Promise<object>, reconcileDeliveredCard: (args?: object, context?: object) => Promise<object>, executorRefusal: (card: object, principal: object) => object|null }}
 */
export function createCardDelivery(deps) {
  let {
    requestCardTick,
    gate,
    resolvePrincipal,
    getCard,
    normalizeCardId,
    cardWorktree,
    cardBaseRepo,
    cardArtifactRevision,
    persistCardMetadata,
    worktreeOps,
    ensureBoard,
    releaseTailColumns,
    rejectTerminalColumnId,
    decisionColumnId,
    getChecks,
    listEvents,
    stateGraph,
    now,
    newId,
    sourceForPrincipal,
    textOrNull,
    asObject,
  } = deps;

  // Whether a card was retired to the reject terminal by the escalation backstop (not by a person or the
  // orchestrator). Read from the durable transition event the backstop minted.
  function isBackstopRetirement(card) {
    return listEvents({ cardId: card.id, eventTypes: ['transition'] }).some(event => (event.sideEffects ?? []).some(effect =>
      effect?.resolution === 'rejected' && String(effect.detail ?? '').startsWith('Automatic re-engagement exhausted')));
  }

  // The commit points of a card's worktree, recorded on its publication: one entry per reviewed commit.
  function publicationCommits(card) {
    return Array.isArray(card?.metadata?.publication?.commits) ? card.metadata.publication.commits : [];
  }

  // Identity of a stored /commit approval: the reviewed base, staged tree, manifest and review time. A
  // commit is recorded once per approval, so a retry of an already committed approval never commits again.
  function commitApprovalId(approval) {
    if (!approval) return null;
    let basis = JSON.stringify([approval.baseSha ?? null, approval.stagedTree ?? null, approval.paths ?? [], approval.reviewedAt ?? null]);
    return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 16);
  }

  // Separated duty: an agent that implemented the card (an execute stage) never commits it or reviews its commit.
  // Orchestrators and people do both. Returns the refusal, or null when the principal may proceed.
  function executorRefusal(card, principal) {
    let implementers = Array.isArray(card.metadata?.implementedByAgents) ? card.metadata.implementedByAgents : [];
    if (principal.kind === 'human') return null;
    if (!implementers.includes(principal.id)) {
      if (principal.kind === 'agent' && isOrchestratorAgent(principal.id)) return null;
      return { ok: false, error: 'orchestrator_required', cardId: card.id };
    }
    return {
      ok: false,
      error: 'executor_may_not_commit',
      cardId: card.id,
      reason: 'the agent that executed this card may not commit or review its commit',
    };
  }

  // The commit entry of a card's publication: the commit, its subject, paths and the approval it was made under.
  async function commitEntry({ wt, approvalId, sha, paths }) {
    let subject = await git(['log', '-1', '--format=%s', sha], wt.path);
    return {
      sha,
      subject: subject.ok ? subject.stdout.trim() : null,
      paths,
      base: wt.baseRef ?? null,
      approvalId,
      at: now(),
    };
  }

  // Records a commit on the card. The publication is rebuilt from the metadata the mutator re-reads, so a write
  // that landed while the commit ran is kept.
  function recordCommit(card, { wt, approvalId, commit }) {
    persistCardMetadata(card, metadata => {
      metadata.publication = {
        ...asObject(metadata.publication),
        branch: wt.branch,
        baseRef: wt.baseRef ?? null,
        commits: [...publicationCommits({ metadata }), commit],
      };
      if (approvalId && commitApprovalId(metadata.commitApproval) === approvalId) {
        metadata.commitApproval = { ...metadata.commitApproval, committedSha: commit.sha };
      }
    });
  }

  // A commit made under the approval whose record was lost (the process ended between the commit and its record):
  // HEAD has the reviewed base as its parent, the reviewed staged tree and the reviewed message. Null otherwise.
  async function headCommitOfApproval(wt, approval, cardId) {
    if (!approval?.baseSha || !approval?.stagedTree || !approval?.message?.subject) return null;
    let head = await git(['log', '-1', '--format=%H %P %T%x00%B'], wt.path);
    if (!head.ok) return null;
    let [header, message] = head.stdout.split('\0');
    let [sha, parent, tree] = header.trim().split(' ');
    if (parent !== approval.baseSha || tree !== approval.stagedTree) return null;
    if (String(message ?? '').trim() !== reviewedCommitMessage(approval, cardId).trim()) return null;
    return sha;
  }

  // The orchestrator's commit decision for a card held after its audit PASSED. `finish` ends the decision once one or
  // more commits landed for it; `no_commit` ends it with a reason. The release tail closes the card on its next pass.
  function recordCommitDecision(card, principal, args) {
    let pending = card.metadata?.commitDecisionPending ?? null;
    if (!pending) {
      return { ok: false, error: 'no_commit_decision_pending', cardId: card.id, reason: 'the card is not waiting for a commit decision' };
    }
    let reason = textOrNull(args.reason);
    let decision;
    if (args.decision === 'finish') {
      let commits = publicationCommits(card).filter(entry => Number(entry.at) >= Number(pending.at));
      if (!commits.length) {
        return {
          ok: false,
          error: 'no_commits_recorded',
          cardId: card.id,
          reason: 'no commit landed for this decision; commit through commit_review and commit_card, or record decision no_commit with a reason',
        };
      }
      decision = { decision: 'committed', commits: commits.map(entry => entry.sha) };
    } else if (args.decision === 'no_commit') {
      if (!reason) return { ok: false, error: 'reason_required', cardId: card.id, reason: 'a no_commit decision needs a reason' };
      decision = { decision: 'no_commit', reason };
    } else {
      return { ok: false, error: 'invalid_commit_decision', cardId: card.id, reason: 'decision must be finish or no_commit' };
    }
    let at = now();
    persistCardMetadata(card, metadata => {
      delete metadata.commitDecisionPending;
      metadata.commitDecision = { ...decision, reason, runId: pending.runId, by: principal.label, at };
    });
    requestCardTick(card);
    return { ok: true, idempotent: false, cardId: card.id, commitDecision: { ...decision, reason, runId: pending.runId, at } };
  }

  async function staleDecision(card) {
    let revision = await cardArtifactRevision(card);
    if (getCard(card.id).version !== card.version) return { ok: false, error: 'card_changed', cardId: card.id };
    let checks = getChecks(card.id);
    let audit = commitAuditOf(card, checks, revision);
    let reason = auditRefusal(audit, revision);
    if (reason || !checkPassed(checks.audit)) {
      return { ok: false, error: 'audit_required', cardId: card.id, reason };
    }
    return null;
  }

  async function completeCard(args = {}, context = {}) {
    let principal = resolvePrincipal(context);
    let card = getCard(normalizeCardId(args));
    let verdict = gate('card.control', principal, { boardId: card.boardId, cardId: card.id });
    if (!verdict.ok) return verdict;
    let refusal = executorRefusal(card, principal);
    if (refusal) return refusal;
    let prior = card.metadata?.commitDecision;
    let reason = textOrNull(args.reason);
    if (!reason) return { ok: false, error: 'reason_required', cardId: card.id };
    if (prior) {
      if (prior.reason !== reason) return { ok: false, error: 'already_decided', cardId: card.id };
      return { ok: true, cardId: card.id, idempotent: true, commitDecision: prior };
    }
    let pending = card.metadata?.commitDecisionPending;
    if (!pending || !checkPassed(getChecks(card.id).audit)) {
      return { ok: false, error: 'audit_required', cardId: card.id };
    }
    if (card.metadata?.orchestratorBlock) return { ok: false, error: 'card_blocked', cardId: card.id };
    if (!cardWorktree(card) && commitAuditOf(card, getChecks(card.id))?.status !== 'approved') {
      return { ok: false, error: 'audit_required', cardId: card.id };
    }
    if (cardWorktree(card)) {
      let denied = await staleDecision(card);
      if (denied) return denied;
    }
    let committed = publicationCommits(card).some(entry => Number(entry.at) >= Number(pending.at));
    return recordCommitDecision(card, principal, { decision: committed ? 'finish' : 'no_commit', reason });
  }

  // The explicit, guarded commit of a card's worktree. Commits the reviewed manifest on the card's own branch and
  // stops there: no merge into the target branch, and no worktree removal (workspace lifecycle cleanup owns that).
  // A card may take zero or more commits, each under its own stored /commit approval. Gated card.control; the
  // approval and commit gate (verifyStoredCommitApproval, commitWorktree) refuse anything unreviewed or stale.
  async function commitCardForCard(args = {}, context = {}) {
    let principal = resolvePrincipal(context);
    let card = getCard(normalizeCardId(args));
    let verdict = gate('card.control', principal, { boardId: card.boardId, cardId: card.id });
    if (!verdict.ok) return verdict;
    let refusal = executorRefusal(card, principal);
    if (refusal) return refusal;
    if (args.decision !== undefined && args.decision !== null) {
      let audit = getChecks(card.id).audit;
      if (!checkPassed(audit)) return { ok: false, error: 'audit_required', cardId: card.id };
      if (audit.artifactRevision && cardWorktree(card)) {
        let denied = await staleDecision(card);
        if (denied) return denied;
      }
      return recordCommitDecision(card, principal, args);
    }
    let wt = cardWorktree(card);
    if (!wt) return { ok: false, error: 'no_worktree', cardId: card.id };
    let approval = card.metadata?.commitApproval ?? null;
    let approvalId = commitApprovalId(approval);
    let recorded = approvalId ? publicationCommits(card).find(entry => entry.approvalId === approvalId) : null;
    if (recorded && card.metadata?.commitDecisionPending) {
      return {
        ok: false,
        error: 'decision_required',
        cardId: card.id,
        reason: 'the commit is recorded and the card waits for the commit decision: call commit_card again with '
          + 'decision finish or no_commit as a top-level argument, not inside commitReview',
      };
    }
    if (recorded) return { ok: true, idempotent: true, cardId: card.id, commit: recorded };
    let recoveredSha = await headCommitOfApproval(wt, approval, card.id);
    let commit;
    if (recoveredSha) {
      commit = await commitEntry({ wt, approvalId, sha: recoveredSha, paths: approval.paths ?? [] });
    } else {
      let repoRoot = wt.repoRoot ?? cardBaseRepo(card);
      let revision = await cardArtifactRevision(card);
      let staleReason = await worktreeOps.verifyStoredCommitApproval({
        worktreePath: wt.path,
        approval,
        manifest: card.metadata?.commitManifest ?? null,
        audit: commitAuditOf(card, getChecks(card.id), revision),
        revision,
      });
      if (staleReason) return { ok: false, error: 'approval_stale', cardId: card.id, reason: staleReason };
      let commitRes = await worktreeOps.commitWorktree({
        worktreePath: wt.path,
        repoRoot,
        baseRef: wt.baseRef ?? null,
        approval,
        cardId: card.id,
        title: card.title,
      });
      if (!commitRes.ok || !commitRes.committed) {
        return { ok: false, error: 'commit_refused', cardId: card.id, reason: commitRes.reason ?? 'the commit did not run' };
      }
      commit = await commitEntry({ wt, approvalId, sha: commitRes.sha, paths: commitRes.paths ?? [] });
    }
    recordCommit(card, { wt, approvalId, commit });
    return { ok: true, idempotent: false, cardId: card.id, commit };
  }

  // Idempotent close of already-delivered work. A card whose audit PASSED and that is held (in the publish column,
  // by the escalation backstop, or retired to the reject terminal by it), closes as delivered. Optional commitShas
  // are resolved to full SHAs, verified (present in the repo and reachable from the target branch) and recorded as
  // the release record, and its source row is corrected to Done. Never commits, merges, replays a run or
  // re-dispatches work; a repeat call is a no-op. Closing delivered work is a person's decision: only a human
  // principal may call it, even though the card.control capability is also held by agents.
  async function reconcileDeliveredCard(args = {}, context = {}) {
    let principal = resolvePrincipal(context);
    let card = getCard(normalizeCardId(args));
    if (principal.kind !== 'human') {
      return {
        ok: false,
        status: 'blocked',
        error: 'human_required',
        cardId: card.id,
        failures: [{
          gate: 'capability',
          reason: 'Only a person at this Portal can close delivered work.',
          capability: CAP.CONTROL,
        }],
      };
    }
    let verdict = gate('card.control', principal, { boardId: card.boardId, cardId: card.id });
    if (!verdict.ok) return verdict;
    let existing = card.metadata?.releaseRecord;
    if (existing?.reconciled === true) {
      let trackerDelivery = await redeliverTrackerResult(card, existing);
      return { ok: true, idempotent: true, cardId: card.id, columnId: card.columnId, releaseRecord: existing, trackerDelivery };
    }
    let board = ensureBoard(card.boardId);
    let { publishColumnId, closeColumnId } = releaseTailColumns(board);
    let rejectColumnId = rejectTerminalColumnId(board);
    if (!closeColumnId) return { ok: false, error: 'no_close_column', cardId: card.id };
    if (!checkPassed(getChecks(card.id).audit)) {
      return { ok: false, error: 'audit_not_passed', cardId: card.id, reason: 'only work whose latest audit PASSED can be closed as delivered' };
    }
    let fromPublish = Boolean(publishColumnId) && card.columnId === publishColumnId;
    let ownerDecides = card.columnId === decisionColumnId(board);
    let backstopRetired = Boolean(rejectColumnId) && card.columnId === rejectColumnId && isBackstopRetirement(card);
    if (!fromPublish && !ownerDecides && !backstopRetired) {
      return {
        ok: false,
        error: 'not_reconcilable',
        cardId: card.id,
        columnId: card.columnId,
        reason: 'only delivered work held in the publish or decision column, or retired by the escalation backstop after its audit PASSED, can be closed as delivered',
      };
    }
    let target = cardWorktree(card);
    let targetBranch = textOrNull(target?.baseRef) ?? textOrNull(card.metadata?.publication?.baseRef);
    let repoRoot = textOrNull(target?.repoRoot) ?? cardBaseRepo(card);
    let commits = [];
    if (args.commitShas !== undefined && args.commitShas !== null) {
      if (!Array.isArray(args.commitShas)) return { ok: false, error: 'invalid_commit_shas', cardId: card.id };
      for (let raw of args.commitShas) {
        let sha = String(raw ?? '').trim().toLowerCase();
        if (!/^[0-9a-f]{7,40}$/.test(sha)) return { ok: false, error: 'invalid_commit_sha', cardId: card.id, sha: String(raw) };
        let resolved = await git(['rev-parse', '--verify', `${sha}^{commit}`], repoRoot);
        if (!resolved.ok) return { ok: false, error: 'unknown_commit', cardId: card.id, sha };
        let fullSha = resolved.stdout.trim();
        if (!targetBranch) return { ok: false, error: 'no_target_branch', cardId: card.id, reason: 'the card records no target branch to verify the commit against' };
        let reachable = await git(['merge-base', '--is-ancestor', fullSha, targetBranch], repoRoot);
        if (!reachable.ok) return { ok: false, error: 'commit_not_on_target_branch', cardId: card.id, sha: fullSha, targetBranch };
        commits.push(fullSha);
      }
    }
    let live = getCard(card.id);
    if (live.version !== card.version) return { ok: false, error: 'card_changed', cardId: card.id, reason: 'the card changed while its commits were verified; retry' };
    let ts = now();
    let reason = textOrNull(args.reason) ?? 'Work delivered: audit PASSED; closed by reconcile_delivered.';
    let releaseRecord = {
      reconciled: true,
      commits,
      targetBranch,
      reason,
      by: principal.label,
      at: ts,
    };
    let metadata = { ...live.metadata, releaseRecord };
    delete metadata.escalation;
    delete metadata.reworkCycles;
    delete metadata.awaitingHuman;
    if (metadata.resolution?.status === 'rejected') {
      metadata.resolution = { status: 'delivered', reason, at: ts, by: principal.label };
    }
    let next = normalizeWorkflowCardInput({
      ...live,
      columnId: closeColumnId,
      lifecycle: 'idle',
      recoveryFlags: normalizeRecoveryFlags((live.recoveryFlags ?? []).filter(flag => flag !== 'needs_audit' && flag !== 'blocked')),
      metadata,
      version: live.version + 1,
      updatedAt: ts,
      updatedBy: principal.label,
    }, {
      id: live.id,
      actor: principal.label,
      now: ts,
      version: live.version + 1,
      createdAt: live.createdAt,
      updatedAt: ts,
    });
    let eventId = newId('transition');
    let event = normalizeWorkflowTransitionEvent({
      id: eventId,
      eventType: 'transition',
      boardId: board.id,
      cardId: card.id,
      fromColumnId: live.columnId,
      toColumnId: closeColumnId,
      actor: principal.label,
      mode: 'manual',
      reason,
      status: 'accepted',
      sideEffects: [{
        type: 'reconcile_delivered',
        commits,
        fromColumnId: live.columnId,
      }],
    }, { id: eventId, now: ts });
    stateGraph.commit([
      { op: 'set', path: `workflowCards/${card.id}`, value: next },
      { op: 'set', path: `workflowTransitions/${event.id}`, value: event },
      ...queueEntryDropOps(stateGraph, card.id),
    ], sourceForPrincipal(principal));
    let trackerDelivery = await redeliverTrackerResult(next, releaseRecord);
    return {
      ok: true,
      idempotent: false,
      cardId: card.id,
      fromColumnId: live.columnId,
      columnId: closeColumnId,
      releaseRecord,
      trackerDelivery,
    };
  }

  // Correct the source row of a tracker-backed card so it shows the Done result: a finished-as-failed journal entry
  // is re-delivered once by the tracker queue that owns it. Recorded on the release record, so a repeat call makes
  // no second delivery; a queue that is not running leaves the state pending for the next call.
  async function redeliverTrackerResult(card, releaseRecord) {
    let tracker = card.metadata?.tracker;
    if (!tracker?.sourceId || !tracker?.taskId) return { state: 'not_tracked' };
    if (releaseRecord.trackerDelivered === true) return { state: 'delivered', idempotent: true };
    let redeliver = redeliveryFor(tracker.sourceId);
    if (!redeliver) return { state: 'pending', reason: 'the tracker source is not running' };
    let commits = releaseRecord.commits ?? [];
    let output = `Board ${card.boardId}, card ${card.id}`
      + (commits.length ? `; commits ${commits.map(sha => sha.slice(0, 12)).join(', ')}` : '')
      + (releaseRecord.targetBranch && commits.length ? ` on ${releaseRecord.targetBranch}` : '');
    let outcome;
    try {
      outcome = await redeliver({
        taskId: tracker.taskId,
        sessionId: card.id,
        output,
        ...(commits.length ? { commitId: commits.join(', ') } : {}),
      });
    } catch (error) {
      return { state: 'pending', reason: error.message };
    }
    if (!outcome.ok) return { state: 'pending', reason: outcome.reason ?? 'not redelivered' };
    persistCardMetadata(card, metadata => {
      metadata.releaseRecord = { ...asObject(metadata.releaseRecord), trackerDelivered: true };
    });
    return { state: 'delivered', idempotent: outcome.idempotent === true };
  }

  return { completeCard, commitCardForCard, reconcileDeliveredCard, executorRefusal };
}
