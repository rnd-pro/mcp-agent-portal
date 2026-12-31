import crypto from 'node:crypto';
import { CAP } from './server/principal.js';
import { plainGit } from './git-command.js';
import {
  checkPassed, isWakeDrivingReturn, normalizeRecoveryFlags, normalizeWorkflowCardInput,
  normalizeWorkflowEscalationState, normalizeWorkflowTransitionEvent,
} from '../iso/workflow-board.js';
import { isOrchestratorAgent } from './project-orchestrators.js';
import {
  auditRefusal, missingCommitChecks, reviewedCommitMessage,
} from './workflow-commit-gate.js';
import { commitAssigned, reconcileAssignedIndex } from './workflow-assigned-checkout.js';
import { pinnedCommitRefusal, treeDiffersOnlyAtPins } from './workflow-commit-submodules.js';
import { redeliveryFor } from './tracker-queue/redeliveries.js';
import { queueEntryDropOps } from './workflow-queue-drop.js';
import { auditHolds, scopeRevision } from './owner-controls/independent-audit.js';
import { createCardPreview } from './preview-publication/card-preview.js';
import { landedApprovalCommit } from './workflow-landed-commit.js';
import { RUNNING_RUN_STATUSES } from './workflow-run-liveness.js';
import { NO_CONTENT_REVISION } from './project-graph/content-revision.js';

/**
 * @param {object} card
 * @returns {boolean}
 */
export function hasReportDecision(card) {
  return Boolean(card.metadata?.commitDecisionPending?.resultOnly || card.metadata?.commitDecision?.resultOnly);
}

/**
 * @param {object[]} runs in start order
 * @param {object} audit
 * @param {string} revision
 * @returns {boolean}
 */
export function reportExecutionMatches(runs, audit, revision) {
  let workers = runs.filter(run => (run.roleRouting?.stage ?? run.routing?.stage) === 'execute');
  let last = workers.at(-1);
  if (last?.status !== 'completed' || !audit.workingDir || !Number.isFinite(audit.startedAt)) return false;
  return workers.every((run, index) => {
    let next = workers[index + 1] ?? audit;
    if (!Number.isFinite(run.startedAt) || !Number.isFinite(run.completedAt)
      || run.startedAt >= next.startedAt || run.completedAt < run.startedAt || run.completedAt > next.startedAt
      || run.workingDir !== audit.workingDir || run.readOnlyCheck?.changed) return false;
    if (run.status === 'completed') return run.technicalContext?.revision === revision;
    let check = run.readOnlyCheck;
    return ['failed', 'error'].includes(run.status) && run.readOnly === true
      && check?.cwd === run.workingDir && !check.files && check.changed === false
      && check.before === revision && check.after === revision;
  });
}

/**
 * @param {object} checks
 * @returns {string}
 */
export function resultAuditCheckKey(checks) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([checks?.audit ?? null, checks?.auditWaiver ?? null])).digest('hex');
}

/**
 * @param {object} board
 * @param {string} columnId
 * @returns {boolean}
 */
export function isSuccessfulClose(board, columnId) {
  return Boolean(columnId && board.columns?.some(column => column.id === columnId
    && column.automation?.action === 'close' && column.automation?.closeKind !== 'rejected'));
}

/**
 * @param {object} board
 * @param {string} columnId
 * @returns {boolean}
 */
export function isRejectedClose(board, columnId) {
  return Boolean(columnId && board.columns?.some(column => column.id === columnId
    && column.automation?.action === 'close' && column.automation?.closeKind === 'rejected'));
}

/**
 * @param {object} card
 * @param {number} at
 * @param {object} [options]
 * @param {boolean} [options.closing] the card closes now, which answers an open question to the owner; a card that was
 *   already closed keeps it
 * @returns {object}
 */
export function settledDeliveryCard(card, at, { closing = false } = {}) {
  let metadata = card.metadata;
  let asksOwner = !closing && Boolean(metadata?.escalation)
    && normalizeWorkflowEscalationState(metadata.escalation).kind === 'needs_human';
  let keys = [
    ...(asksOwner ? [] : ['escalation']), 'reworkCycles', 'awaitingHuman', 'commitDecisionPending',
    'orchestratorTurn', 'orchestratorBlock', 'dependencyDecision',
  ];
  let flags = card.recoveryFlags ?? [];
  let staleFlags = ['blocked', 'needs_audit', 'needs_resume', 'recovering'];
  let clearKeys = keys.some(key => key in (metadata ?? {}));
  let clearReturns = Array.isArray(metadata?.returns) && metadata.returns.some(isWakeDrivingReturn);
  let clearFlags = flags.some(flag => staleFlags.includes(flag));
  if (!clearKeys && !clearReturns && !clearFlags) return card;
  let next = { ...metadata };
  if (clearKeys) for (let key of keys) delete next[key];
  if (clearReturns) {
    next.returns = metadata.returns.map(item =>
      isWakeDrivingReturn(item) ? { ...item, consumedAt: at } : item);
  }
  return {
    ...card, metadata: next,
    recoveryFlags: clearFlags ? flags.filter(flag => !staleFlags.includes(flag)) : flags,
  };
}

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
    splitRefusal,
    gate,
    resolvePrincipal,
    getCard,
    normalizeCardId,
    cardWorktree,
    reportScope,
    assignedChanges,
    cardFileScope,
    deliveryCheckout = cardWorktree,
    cardBaseRepo,
    cardArtifactRevision,
    auditArtifactRevision,
    isTerminalCard,
    getRunsForCard,
    hasRuntimeAdvanceOwner,
    persistCardMetadata,
    worktreeOps,
    sharedCopies,
    branchPush,
    ensureBoard,
    releaseTailColumns,
    rejectTerminalColumnId,
    decisionColumnId,
    getChecks,
    commitAuditFor,
    listEvents,
    stateGraph,
    now,
    newId,
    sourceForPrincipal,
    textOrNull,
    asObject,
    projectRuleOf,
    previewPublication,
  } = deps;
  let cardPreview = createCardPreview({
    getCard,
    cardWorktree,
    sharedSourceOf: card => sharedCopies.previewSource(card),
    auditRefusalOf: (card, revision) => staleDecision(card, { revision }),
    projectRuleOf,
    persistCardMetadata,
    now,
  }, previewPublication);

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

  function manifestMatches(card, approval) {
    let manifest = card.metadata?.commitManifest;
    return Array.isArray(manifest) && Array.isArray(approval?.paths)
      && JSON.stringify([...manifest].sort()) === JSON.stringify([...approval.paths].sort());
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
  async function commitEntry({ wt, approvalId, sha, paths, submodules = [] }) {
    let subject = await plainGit(['log', '-1', '--format=%s', sha], wt.path);
    return {
      sha,
      subject: subject.ok ? subject.stdout.trim() : null,
      paths,
      base: wt.baseRef ?? null,
      approvalId,
      at: now(),
      ...(submodules.length ? { submodules } : {}),
    };
  }

  // The submodule commits a recovered parent commit pins: each pin names the commit made for that submodule.
  async function pinnedSubmodules(wt, approvalSubmodules) {
    return Promise.all(approvalSubmodules.map(async sub => {
      let pin = await plainGit(['rev-parse', `HEAD:${sub.path}`], wt.path);
      return { path: sub.path, sha: pin.stdout.trim(), branch: wt.branch };
    }));
  }

  // Records a commit on the card. The publication is rebuilt from the metadata the mutator re-reads, so a write
  // that landed while the commit ran is kept. The push comes first: a stop between the two records the commit again.
  function recordCommit(card, { wt, approvalId, commit }) {
    branchPush.queue(card, wt, commit);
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
    sharedCopies.release(card);
  }

  // A commit made under the approval whose record was lost (the process ended between the commit and its record):
  // HEAD has the reviewed base as its parent, the reviewed staged tree and the reviewed message. Null otherwise.
  async function headCommitOfApproval(wt, approval, cardId) {
    // Other cards commit to the shared branch too, so the commit is found by its card and its content.
    if (wt.shared) return sharedCopies.landed(getCard(cardId), approval);
    if (!approval?.baseSha || !approval?.stagedTree || !approval?.message?.subject) return null;
    let head = await plainGit(['log', '-1', '--format=%H %P %T%x00%B'], wt.path);
    if (!head.ok) return null;
    let [header, message] = head.stdout.split('\0');
    let [sha, parent, tree] = header.trim().split(' ');
    if (parent !== approval.baseSha) return null;
    let pinsOnly = await treeDiffersOnlyAtPins(wt.path, approval.stagedTree, tree, (approval.submodules ?? []).map(sub => sub.path));
    if (!pinsOnly) return null;
    if (String(message ?? '').trim() !== reviewedCommitMessage(approval, cardId).trim()) return null;
    if (await submoduleRecoveryRefusal(wt, approval, cardId)) return null;
    return sha;
  }

  async function submoduleRecoveryRefusal(wt, approval, cardId) {
    let message = reviewedCommitMessage(approval, cardId);
    for (let sub of approval.submodules ?? []) {
      let refusal = await pinnedCommitRefusal(wt.path, sub, message, wt.branch);
      if (refusal) return refusal;
    }
    return null;
  }

  async function recoverCommit(card, wt, revision) {
    let approval = card.metadata?.commitApproval;
    if (!approval) return { ok: true, commit: null };
    let branch = await plainGit(['symbolic-ref', '--short', 'HEAD'], wt.path);
    if (!branch.ok || branch.stdout.trim() !== wt.branch) {
      return { ok: false, reason: 'the card is no longer on its reviewed branch' };
    }
    let head = await plainGit(['rev-parse', 'HEAD'], wt.path);
    if (!head.ok) return { ok: false, reason: 'cannot read the card HEAD' };
    if (head.stdout.trim() === (approval.baseSha ?? wt.baseSha)) return { ok: true, commit: null };
    if (wt.shared && !await sharedCopies.landed(card, approval)) return { ok: true, commit: null };
    let audit = commitAuditFor(card, revision);
    if (!approval.baseSha || !approval.stagedTree || !revision
      || approval.artifactRevision !== revision || auditRefusal(audit, revision)
      || auditHolds(card) || !checkPassed(getChecks(card.id).audit)
      || (audit?.scopeRevision && audit.scopeRevision !== scopeRevision(card))
      || approval.targetBranch !== wt.baseRef || missingCommitChecks(approval).length
      || !manifestMatches(card, approval)) {
      return { ok: false, reason: 'the landed commit no longer matches the reviewed approval' };
    }
    let sha = await headCommitOfApproval(wt, approval, card.id);
    if (!sha) {
      let reason = await submoduleRecoveryRefusal(wt, approval, card.id);
      return { ok: false, reason: reason ?? 'the card HEAD does not match the reviewed commit' };
    }
    if (wt.assigned) {
      let reason = await reconcileAssignedIndex(wt.path, approval, sha);
      if (reason) return { ok: false, reason };
    }
    let commit = await commitEntry({
      wt,
      approvalId: commitApprovalId(approval),
      sha,
      paths: approval.paths,
      submodules: await pinnedSubmodules(wt, approval.submodules ?? []),
    });
    return { ok: true, commit };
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
      let landed = args.landed ?? null;
      let commits = landed
        ? publicationCommits(card).filter(entry => entry.sha === landed.sha && entry.approvalId === landed.approvalId)
        : publicationCommits(card).filter(entry => Number(entry.at) >= Number(pending.at));
      if (!commits.length) {
        return {
          ok: false,
          error: 'no_commits_recorded',
          cardId: card.id,
          reason: 'no commit landed for this decision; commit through commit_review and commit_card, or record decision no_commit with a reason',
        };
      }
      decision = {
        decision: 'committed',
        commits: commits.map(entry => entry.sha),
        ...(landed ? { landedApprovalRevision: landed.approvalRevision } : {}),
      };
    } else if (args.decision === 'no_commit') {
      if (!reason) return { ok: false, error: 'reason_required', cardId: card.id, reason: 'a no_commit decision needs a reason' };
      let approvedCommit = card.metadata?.commitApproval?.committedSha;
      if (approvedCommit || publicationCommits(card).some(entry => Number(entry.at) >= Number(pending.at))) {
        return {
          ok: false,
          error: 'commits_recorded',
          cardId: card.id,
          reason: 'an approved commit is recorded for this card; close it with complete_card instead of no_commit',
        };
      }
      decision = { decision: 'no_commit', reason };
    } else {
      return { ok: false, error: 'invalid_commit_decision', cardId: card.id, reason: 'decision must be finish or no_commit' };
    }
    let at = now();
    persistCardMetadata(card, metadata => {
      delete metadata.commitDecisionPending;
      metadata.commitDecision = {
        ...decision, reason, runId: pending.runId, by: principal.label, at,
        ...(pending.resultOnly ? { resultOnly: true } : {}),
        artifactRevision: args.artifactRevision ?? null,
        scopeRevision: scopeRevision(card),
      };
    });
    requestCardTick(card);
    return { ok: true, idempotent: false, cardId: card.id, commitDecision: { ...decision, reason, runId: pending.runId, at } };
  }

  function resultAuditValid(card, revision) {
    let receipt = card.metadata?.resultAudit;
    let checks = getChecks(card.id);
    if (!receipt || card.metadata.commitApproval || auditHolds(card) || !checkPassed(checks.audit)
      || (hasReportDecision(card) && !reportScope(card))
      || receipt.scopeRevision !== scopeRevision(card) || receipt.artifactRevision !== revision
      || (checks.audit?.artifactRevision && checks.audit.artifactRevision !== revision)
      || (checks.audit?.scopeRevision && checks.audit.scopeRevision !== receipt.scopeRevision)
      || receipt.checkKey !== resultAuditCheckKey(checks)) return false;
    let runs = getRunsForCard(card.id);
    let audit = runs.find(run => run.id === receipt.runId && run.status === 'completed');
    if (hasReportDecision(card) && (!audit || !reportExecutionMatches(runs, audit, revision))) return false;
    return Boolean(audit && !runs.some(run => {
      let stage = run.roleRouting?.stage ?? run.routing?.stage;
      return ['execute', 'audit'].includes(stage)
        && Number(run.startedAt) > Number(audit.completedAt ?? audit.updatedAt ?? 0);
    }));
  }

  async function staleDecision(card, { resultOnly = false, revision = null } = {}) {
    revision ??= await deliveryRevision(card);
    if (getCard(card.id).version !== card.version) return { ok: false, error: 'card_changed', cardId: card.id };
    let checks = getChecks(card.id);
    let audit = commitAuditFor(card, revision);
    if (resultOnly && resultAuditValid(card, revision)) return null;
    if (hasReportDecision(card)) {
      return { ok: false, error: 'audit_required', cardId: card.id };
    }
    let reason = auditRefusal(audit, revision);
    if (reason || auditHolds(card) || !checkPassed(checks.audit)
      || (audit?.scopeRevision && audit.scopeRevision !== scopeRevision(card))) {
      return { ok: false, error: 'audit_required', cardId: card.id, reason };
    }
    return null;
  }

  // The revision the card's delivery is judged on. In a shared copy the card's files equal the approved commit again, so
  // the commit-based revision of that commit is the empty revision that its current audit passed.
  async function deliveryRevision(card) {
    let wt = deliveryCheckout(card);
    if (!wt) return (await auditArtifactRevision(card))?.key ?? null;
    let key = await cardArtifactRevision(card);
    let approval = card.metadata?.commitApproval;
    if (!wt.shared || !approval || key !== approval.artifactRevision) return key;
    let current = await auditArtifactRevision(card);
    let checks = getChecks(card.id);
    let passedEmpty = checkPassed(checks.audit) && checks.audit.artifactRevision === NO_CONTENT_REVISION;
    return current?.commit === approval.committedSha && passedEmpty ? NO_CONTENT_REVISION : key;
  }

  // The approved commit that landed although the card's files are empty again (its own merge or a shared copy),
  // with the approval revision that made it. Null unless the approval itself proves the commit.
  async function landedRecord(card, revision) {
    let approval = card.metadata?.commitApproval;
    let wt = deliveryCheckout(card);
    if (!approval || !wt) return null;
    let approvalId = commitApprovalId(approval);
    let sha = await landedApprovalCommit({
      card, wt, revision, runs: getRunsForCard(card.id), entries: publicationCommits(card),
      approvalId, manifestOk: manifestMatches(card, approval),
    });
    return sha ? { sha, approvalId, approvalRevision: approval.artifactRevision } : null;
  }

  async function authorizedCommit(card, revision, since = 0) {
    let approval = card.metadata?.commitApproval;
    let matches = Boolean(revision && approval?.artifactRevision === revision
      && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(approval.committedSha ?? '')
      && manifestMatches(card, approval)
      && publicationCommits(card).some(entry => entry.sha === approval.committedSha
        && entry.approvalId === commitApprovalId(approval) && Number(entry.at) >= Number(since)));
    let wt = deliveryCheckout(card);
    if (!wt?.branch) return false;
    if (!matches) return Boolean(await landedRecord(card, revision));
    let branch = await plainGit(['symbolic-ref', '--short', 'HEAD'], wt.path);
    if (!branch.ok || branch.stdout.trim() !== wt.branch) return false;
    let reachable = await plainGit(['merge-base', '--is-ancestor', approval.committedSha, 'HEAD'], wt.path, { keepShallow: true });
    return reachable.ok;
  }

  async function completionRefusal(card) {
    let pending = splitRefusal(card);
    if (pending) return { ok: false, error: 'execution_delivery', reason: pending, cardId: card.id };
    let decision = card.metadata?.commitDecision;
    if (!decision || card.metadata?.orchestratorBlock) {
      return { ok: false, error: 'card_blocked', cardId: card.id };
    }
    if (!['committed', 'no_commit'].includes(decision.decision)) {
      return { ok: false, error: 'invalid_commit_decision', cardId: card.id };
    }
    if (decision.scopeRevision !== scopeRevision(card)) {
      return { ok: false, error: 'audit_required', cardId: card.id };
    }
    if (auditHolds(card) || !checkPassed(getChecks(card.id).audit)) {
      return { ok: false, error: 'audit_required', cardId: card.id };
    }
    if (!deliveryCheckout(card) && isTerminalCard(card)
      && Object.hasOwn(card.metadata, 'releasedArtifactRevision')
      && card.metadata.releasedArtifactRevision === decision.artifactRevision) {
      let { committedSha } = card.metadata.commitApproval ?? {};
      if (decision.decision === 'committed' && !(committedSha && decision.commits?.includes(committedSha))) {
        return { ok: false, error: 'approval_stale', cardId: card.id };
      }
      let audit = commitAuditFor(card, decision.artifactRevision);
      if (resultAuditValid(card, decision.artifactRevision)
        || !auditRefusal(audit, decision.artifactRevision)) return null;
      return { ok: false, error: 'audit_required', cardId: card.id };
    }
    let denied = await staleDecision(card, { resultOnly: decision.decision === 'no_commit' });
    if (denied) return denied;
    let revision = await deliveryRevision(card);
    if (decision.artifactRevision !== revision) {
      return { ok: false, error: 'audit_required', cardId: card.id };
    }
    if (decision.decision === 'committed'
      && (!(await authorizedCommit(card, revision))
        || !decision.commits?.includes(card.metadata.commitApproval.committedSha))) {
      return { ok: false, error: 'approval_stale', cardId: card.id };
    }
    if (decision.decision === 'no_commit' && card.metadata?.commitApproval?.committedSha) {
      return { ok: false, error: 'approval_stale', cardId: card.id };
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
    let outstanding = splitRefusal(card);
    if (outstanding) return { ok: false, error: 'execution_delivery', reason: outstanding, cardId: card.id };
    let prior = card.metadata?.commitDecision;
    let reason = textOrNull(args.reason);
    if (!reason) return { ok: false, error: 'reason_required', cardId: card.id };
    if (prior) {
      if (isRejectedClose(ensureBoard(card.boardId), card.columnId)) {
        return { ok: false, error: 'already_decided', cardId: card.id };
      }
      if (prior.decision === 'committed' && isSuccessfulClose(ensureBoard(card.boardId), card.columnId)
        && !card.metadata?.commitDecisionPending
        && !getRunsForCard(card.id).some(run => RUNNING_RUN_STATUSES.has(run.status))) {
        return { ok: true, cardId: card.id, idempotent: true, commitDecision: prior };
      }
      let denied = await completionRefusal(card);
      if (denied) return denied;
      if (prior.decision !== 'committed' && prior.reason !== reason) {
        return { ok: false, error: 'already_decided', cardId: card.id };
      }
      return { ok: true, cardId: card.id, idempotent: true, commitDecision: prior };
    }
    let pending = card.metadata?.commitDecisionPending;
    if (!pending || auditHolds(card) || !checkPassed(getChecks(card.id).audit)) {
      return { ok: false, error: 'audit_required', cardId: card.id };
    }
    if (card.metadata?.orchestratorBlock) return { ok: false, error: 'card_blocked', cardId: card.id };
    let denied = await staleDecision(card, { resultOnly: true });
    if (denied) return denied;
    let revision = await deliveryRevision(card);
    let landed = await landedRecord(card, revision);
    let committed = Boolean(landed) || await authorizedCommit(card, revision, pending.at);
    if (!committed && deliveryCheckout(card) && card.metadata?.commitApproval) {
      let recovered = await recoverCommit(card, deliveryCheckout(card), revision);
      if (!recovered.ok) {
        return { ok: false, error: 'approval_stale', cardId: card.id, reason: recovered.reason };
      }
      if (recovered.commit) {
        if (getCard(card.id).version !== card.version) {
          return { ok: false, error: 'card_changed', cardId: card.id };
        }
        recordCommit(card, {
          wt: deliveryCheckout(card), approvalId: commitApprovalId(card.metadata.commitApproval),
          commit: recovered.commit,
        });
        card = getCard(card.id);
        committed = await authorizedCommit(card, revision, pending.at);
      }
    }
    if (!committed && (card.metadata?.commitApproval?.committedSha
      || publicationCommits(card).some(entry => Number(entry.at) >= Number(pending.at)))) {
      return { ok: false, error: 'approval_stale', cardId: card.id };
    }
    if (!committed && !cardWorktree(card) && (cardFileScope(card).length || card.metadata.assignedCheckout) && !reportScope(card)) {
      let changes = await assignedChanges(card);
      if (changes === null) {
        return { ok: false, error: 'checkout_unverified', cardId: card.id, reason: 'verify the assigned checkout and declare the reviewed files' };
      }
      if (changes) {
        return { ok: false, error: 'decision_required', cardId: card.id, reason: 'review the changed files or explicitly record no_commit and its reason through commit_card' };
      }
    }
    if (getCard(card.id).version !== card.version) return { ok: false, error: 'card_changed', cardId: card.id };
    return recordCommitDecision(card, principal, {
      decision: committed ? 'finish' : 'no_commit', reason, artifactRevision: revision, landed,
    });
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
    if (hasReportDecision(card)) {
      return { ok: false, error: 'result_only', cardId: card.id };
    }
    if (Object.hasOwn(args, 'gitMerge') || Object.hasOwn(args, 'gitPrepare')) return deps.mergeCard(args, context);
    if (args.preview !== undefined && args.preview !== null) {
      return cardPreview.request(card, args.preview, { person: principal.kind === 'human' });
    }
    let outstanding = splitRefusal(card);
    if (outstanding) return { ok: false, error: 'execution_delivery', reason: outstanding, cardId: card.id };
    if (card.metadata?.commitDecision?.decision === 'committed' && !card.metadata?.commitDecisionPending) {
      return { ok: false, error: 'already_decided', cardId: card.id };
    }
    if (args.decision !== undefined && args.decision !== null) {
      if (card.metadata?.orchestratorBlock) return { ok: false, error: 'card_blocked', cardId: card.id };
      let audit = getChecks(card.id).audit;
      if (!checkPassed(audit)) return { ok: false, error: 'audit_required', cardId: card.id };
      let denied = await staleDecision(card, { resultOnly: args.decision === 'no_commit' });
      if (denied) return denied;
      let revision = await deliveryRevision(card);
      if (deliveryCheckout(card) && card.metadata?.commitApproval
        && !(await authorizedCommit(card, revision, card.metadata?.commitDecisionPending?.at))) {
        let recovery = await recoverCommit(card, deliveryCheckout(card), revision);
        if (!recovery.ok) {
          return { ok: false, error: 'approval_stale', cardId: card.id, reason: recovery.reason };
        }
        if (recovery.commit) {
          return {
            ok: false, error: 'decision_required', cardId: card.id,
            reason: 'the approved commit already landed; verify any required delivery evidence before calling complete_card to recover its record',
          };
        }
      }
      if (getCard(card.id).version !== card.version) {
        return { ok: false, error: 'card_changed', cardId: card.id };
      }
      if (args.decision === 'finish' && publicationCommits(card).length
        && !(await authorizedCommit(card, revision, card.metadata?.commitDecisionPending?.at))) {
        return { ok: false, error: 'approval_stale', cardId: card.id };
      }
      let landed = args.decision === 'finish' ? await landedRecord(card, revision) : null;
      return recordCommitDecision(card, principal, { ...args, artifactRevision: revision, landed });
    }
    let wt = deliveryCheckout(card);
    if (!wt) return { ok: false, error: 'no_worktree', cardId: card.id };
    let approval = card.metadata?.commitApproval ?? null;
    let approvalId = commitApprovalId(approval);
    let recorded = approvalId ? publicationCommits(card).find(entry => entry.approvalId === approvalId) : null;
    // The index refresh after the commit may have failed: finding the commit runs it again.
    if (recorded && wt.shared) await sharedCopies.landed(card, approval);
    if (recorded && card.metadata?.commitDecisionPending) {
      return {
        ok: false,
        error: 'decision_required',
        cardId: card.id,
        reason: 'the commit is recorded and the card waits for the commit decision: verify any required delivery evidence, then call commit_card again with '
          + 'decision finish or no_commit as a top-level argument, not inside commitReview',
      };
    }
    if (recorded) {
      if (!manifestMatches(card, approval)
        || !(await authorizedCommit(card, await cardArtifactRevision(card)))) {
        return { ok: false, error: 'approval_stale', cardId: card.id };
      }
      return { ok: true, idempotent: true, cardId: card.id, commit: recorded };
    }
    let revision = await cardArtifactRevision(card);
    let head = approval?.artifactRevision && revision
      ? await headCommitOfApproval(wt, approval, card.id) : null;
    let recovery = head ? await recoverCommit(card, wt, revision) : { ok: true, commit: null };
    if (!recovery.ok) {
      return { ok: false, error: 'approval_stale', cardId: card.id, reason: recovery.reason };
    }
    let commit;
    if (recovery.commit) {
      if (getCard(card.id).version !== card.version) {
        return { ok: false, error: 'card_changed', cardId: card.id };
      }
      commit = recovery.commit;
    } else {
      let repoRoot = wt.repoRoot ?? cardBaseRepo(card);
      let staleReason = await worktreeOps.verifyStoredCommitApproval({
        worktreePath: wt.path,
        approval,
        manifest: card.metadata?.commitManifest ?? null,
        audit: commitAuditFor(card, revision),
        revision,
      });
      if (staleReason) return { ok: false, error: 'approval_stale', cardId: card.id, reason: staleReason };
      let commitRes = wt.assigned
        ? await commitAssigned(wt, approval, card.id, () => getCard(card.id).version === card.version)
        : wt.shared ? await sharedCopies.commit(card, approval) : await worktreeOps.commitWorktree({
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
      commit = await commitEntry({
        wt, approvalId, sha: commitRes.sha, paths: commitRes.paths ?? [], submodules: commitRes.submodules ?? [],
      });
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
    let pending = splitRefusal(card);
    if (pending) return { ok: false, error: 'execution_delivery', reason: pending, cardId: card.id };
    let existing = card.metadata?.releaseRecord;
    if (existing?.reconciled === true) {
      if (isSuccessfulClose(ensureBoard(card.boardId), card.columnId)) {
        let repaired = settledDeliveryCard(card, now());
        if (repaired !== card) {
          let at = now();
          stateGraph.commit([{
            op: 'set', path: `workflowCards/${card.id}`,
            value: { ...repaired, version: card.version + 1,
              updatedAt: at, updatedBy: principal.label },
          }], sourceForPrincipal(principal));
          card = getCard(card.id);
        }
      }
      let trackerDelivery = await redeliverTrackerResult(card, existing);
      return { ok: true, idempotent: true, cardId: card.id, columnId: card.columnId, releaseRecord: existing, trackerDelivery };
    }
    let board = ensureBoard(card.boardId);
    let { publishColumnId, closeColumnId } = releaseTailColumns(board);
    let rejectColumnId = rejectTerminalColumnId(board);
    if (!isSuccessfulClose(board, closeColumnId)) {
      return { ok: false, error: 'no_close_column', cardId: card.id };
    }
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
    let target = deliveryCheckout(card);
    let targetBranch = textOrNull(target?.baseRef) ?? textOrNull(card.metadata?.publication?.baseRef);
    let repoRoot = textOrNull(target?.repoRoot) ?? cardBaseRepo(card);
    let commits = [];
    if (args.commitShas !== undefined && args.commitShas !== null) {
      if (!Array.isArray(args.commitShas)) return { ok: false, error: 'invalid_commit_shas', cardId: card.id };
      for (let raw of args.commitShas) {
        let sha = String(raw ?? '').trim().toLowerCase();
        if (!/^[0-9a-f]{7,40}$/.test(sha)) return { ok: false, error: 'invalid_commit_sha', cardId: card.id, sha: String(raw) };
        let resolved = await plainGit(['rev-parse', '--verify', `${sha}^{commit}`], repoRoot);
        if (!resolved.ok) return { ok: false, error: 'unknown_commit', cardId: card.id, sha };
        let fullSha = resolved.stdout.trim();
        if (!targetBranch) return { ok: false, error: 'no_target_branch', cardId: card.id, reason: 'the card records no target branch to verify the commit against' };
        let reachable = await plainGit(['merge-base', '--is-ancestor', fullSha, targetBranch], repoRoot, { keepShallow: true });
        if (!reachable.ok) return { ok: false, error: 'commit_not_on_target_branch', cardId: card.id, sha: fullSha, targetBranch };
        commits.push(fullSha);
      }
    }
    let live = getCard(card.id);
    if (live.version !== card.version) return { ok: false, error: 'card_changed', cardId: card.id, reason: 'the card changed while its commits were verified; retry' };
    let ts = now();
    let outstanding = splitRefusal(live);
    if (outstanding) return { ok: false, error: 'execution_delivery', reason: outstanding, cardId: card.id };
    let reason = textOrNull(args.reason) ?? 'Work delivered: audit PASSED; closed by reconcile_delivered.';
    let releaseRecord = {
      reconciled: true,
      commits,
      targetBranch,
      reason,
      by: principal.label,
      at: ts,
    };
    let settled = settledDeliveryCard(live, ts, { closing: true });
    let liveOwner = hasRuntimeAdvanceOwner(live);
    let metadata = { ...settled.metadata, releaseRecord };
    if (metadata.resolution?.status === 'rejected') {
      metadata.resolution = { status: 'delivered', reason, at: ts, by: principal.label };
    }
    let next = normalizeWorkflowCardInput({
      ...live,
      columnId: closeColumnId,
      lifecycle: liveOwner ? live.lifecycle : 'idle',
      recoveryFlags: normalizeRecoveryFlags(settled.recoveryFlags),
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
      ...(!liveOwner ? queueEntryDropOps(stateGraph, card.id) : []),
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

  return { completeCard, commitCardForCard, reconcileDeliveredCard, executorRefusal, completionRefusal, authorizedCommit };
}
