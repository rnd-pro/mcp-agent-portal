// One explicit form of commit_card. No scheduled write: even recovery reads the pull before it decides anything.
import { isDeepStrictEqual } from 'node:util';
import { commandRunOn } from '../../packages/agent-pool-mcp/src/operations/checkout-commit.js';
import { validGitMergeCall, validGitPrepareCall } from '../../packages/agent-pool-mcp/src/runner/read-only-calls.js';
import { isRecordId } from '../iso/safe-keys.js';
import { checkFailed, normalizeWorkflowDependsOn } from '../iso/workflow-board.js';
import { githubRepository } from './branch-push/remote-branch.js';
import { decidingAudit } from './card-audits.js';
import { plainGit } from './git-command.js';
import { operationHistory } from './main-rights/operation-history.js';
import { RightRefusal } from './main-rights/rights.js';
import { auditEvidence } from './owner-controls/audit-evidence.js';
import { independentAuditOf, scopeRevision } from './owner-controls/independent-audit.js';
import { createPullRequestGithub } from './runtime-continuity/development-github.js';
import { mergeIntoMainRule } from './team-memory/project-rule.js';
import { pullCheckout } from './workflow-assigned-checkout.js';
import { cleanReviewedCommit } from './workflow-board-probes.js';
import { independentReviewer } from './workflow-commit-gate.js';
import { checkPreparedReview, importTests, receiptTarget } from './workflow-git-evidence.js';

function linked(card, other) {
  if (card.boardId !== other.boardId || card.projectId !== other.projectId) return false;
  if (card.id === other.id) return true;
  let a = card.metadata.tracker;
  let b = other.metadata.tracker;
  if ((a || b) && (!a?.sourceId || a.sourceId !== b?.sourceId)) return false;
  return [[card, other], [other, card]].some(([from, to]) =>
    normalizeWorkflowDependsOn(from.dependsOn).some(edge => edge.cardId === to.id)
    || (Array.isArray(from.metadata.tracker?.relatedCardIds) && from.metadata.tracker.relatedCardIds.includes(to.id)));
}

// The board owns the review run. A pasted signature, a waived check, an executor or a review of uncommitted files
// cannot identify a reviewed PR. The reviewer assesses the applicable tests, including projects without a CI job.
function approval(card, actor, head, record, runs, { eligible, recordedPass }) {
  let { checks = {}, updatedAt } = record ?? {};
  let check = checks.audit;
  let scope = scopeRevision(card);
  let owner = independentAuditOf(card);
  let approvals = [];
  if (owner?.status === 'approved' && owner.readOnly === true && owner.id && owner.taskId && owner.scopeRevision === scope) {
    approvals.push({ id: owner.id, reviewer: owner.reviewer, source: 'owner', at: owner.completedAt,
      commit: owner.commit, artifactRevision: owner.artifactRevision, startedAt: owner.requestedAt });
  }
  if (check?.status === 'passed' && !check.waiver && check.ok !== false && check.commit === head) {
    let run = runs.find(item => {
      let proof = item.auditRevision;
      if (!proof || proof.resultOnly || proof.commit !== head || proof.artifactRevision !== check.artifactRevision
        || proof.scopeRevision !== scope || item.leaseOwner !== check.signedBy) return false;
      return check.source === 'review_run'
        ? check.runId === item.id && check.scopeRevision === scope && (proof.reviewPassedAt === check.at
          || (!proof.reviewPassedAt && recordedPass(card, item)))
        : proof.passedAt === check.at;
    });
    if (run && eligible(card, run)) {
      approvals.push({ id: run.id, reviewer: run.leaseOwner, source: 'board', at: check.at,
        commit: head, artifactRevision: check.artifactRevision, startedAt: run.startedAt });
    }
  }
  let verdict = decidingAudit({ card, check, runs, approvals, checkedAt: updatedAt });
  let proof = approvals.find(item => item === verdict);
  if (!proof?.artifactRevision || !Number.isFinite(proof.at) || !Number.isFinite(proof.startedAt)
    || proof.commit !== head || proof.reviewer === actor || !independentReviewer(card, proof.reviewer)
    || proof.startedAt < card.metadata.auditRequestedAt || proof.at < proof.startedAt
    || runs.some(run => run.id !== proof.id && ['execute', 'audit'].includes(run.roleRouting?.stage)
      && (!run.completedAt || run.completedAt > proof.at))) {
    throw new RightRefusal('merge_audit', 'Use the latest independent PASS for the full PR head in a clean checkout, including applicable checks.');
  }
  for (let [name, item] of Object.entries(checks)) {
    if (name === 'auditWaiver' || (item?.commit && item.commit !== head)
      || (item?.artifactRevision && item.artifactRevision !== proof.artifactRevision)) continue;
    if (checkFailed(item) || item?.ok === false) throw new RightRefusal('merge_checks', 'Resolve the failed check on this revision.');
  }
  return { ...proof, scope };
}

// Reuse an applicable host result shown to the independent reviewer, or an existing successful test operation
// of this exact clean commit. The absence of GitHub CI alone says nothing about local testing.
function verification(runs, record, proof, cardId, history) {
  let test = commandRunOn(history(), { commit: proof.commit, argv: ['npm', 'test'] });
  if (test) {
    if (test.commit !== proof.commit || test.exitReason !== 'success' || test.exitCode !== 0) {
      throw new RightRefusal('merge_checks', 'The latest test operation on this commit failed.');
    }
    if (test.leaseId) return test.leaseId;
  }
  // Ask for the existing host tests field alone so the prompt's limit on displayed reports cannot hide it.
  let check = record?.checks?.tests;
  if (check?.commit != null && check.commit !== proof.commit) {
    throw new RightRefusal('merge_checks', 'The recorded host tests name another commit.');
  }
  let tests = { ...record, checks: { tests: check } };
  let evidence = auditEvidence(runs, tests, proof.artifactRevision, cardId, true, proof.scope);
  let verified = evidence.find(item => item.source === 'verified_update' && item.passed && item.check === 'tests');
  if (!verified) {
    throw new RightRefusal('merge_checks', 'Reuse the verified host tests field for this execution or a recorded test operation for this commit.');
  }
  return `${verified.runId}:${verified.check}`;
}

async function repositoryOf(root) {
  let names = [];
  for (let flags of [[], ['--push']]) {
    let result = await plainGit(['remote', 'get-url', ...flags, '--all', 'origin'], root);
    let url = result.stdout.trim();
    let name = result.ok && !/\s/.test(url) && githubRepository(url);
    if (!name) return null;
    names.push(name.toLowerCase());
  }
  return names[0] === names[1] ? names[0] : null;
}

function checkPull(pull, repository, request) {
  if (pull?.number !== request.number || pull.base?.repo?.full_name?.toLowerCase() !== repository
    || pull.base.ref !== 'main' || pull.head?.repo?.full_name?.toLowerCase() !== repository
    || pull.head.sha !== request.head || !pull.head.ref || pull.head.ref === 'main') {
    throw new RightRefusal('merge_target', 'Check the project repository, PR, main target and reviewed head.');
  }
  if (pull.merged === true) return;
  if (pull.state !== 'open' || pull.draft !== false || pull.merged !== false
    || pull.mergeable !== true || pull.mergeable_state !== 'clean' || pull.auto_merge) {
    throw new RightRefusal('merge_pending', 'Check the PR readiness, required checks and protections. No write submitted.');
  }
}

/**
 * @param {Record<string, any>} deps workflow board authorities, always read from the active graph
 * @param {Record<string, any>} [options] substitutes for external reads and GitHub in an in-memory fixture
 */
export function createCardMerge(deps, options = {}) {
  let { stateGraph, now, source, authorize, workingDir, worktree } = deps;
  let { github = createPullRequestGithub(), ruleOf = mergeIntoMainRule, repository = repositoryOf,
    history = operationHistory, revisionOf = deps.revisionOf, clean = cleanReviewedCommit } = options;

  function participants(args, context) {
    let { card, project, audited, actor } = authorize(args, context);
    if (audited.id !== card.id && (card.metadata.assignedCheckout?.pull || audited.metadata.assignedCheckout?.pull)) {
      throw new RightRefusal('merge_binding', 'Use the independent review of this prepared delivery card.');
    }
    if (!linked(card, audited)) throw new RightRefusal('merge_link', 'Name this card or a directly related card in the same project.');
    return { project, audited, actor };
  }

  function evidence(args, { project, audited, actor }, grant, repo) {
    let link = audited.metadata.assignedCheckout;
    let pull = link?.pull;
    if (pull && (!grant.prepare || pull.repository !== repo || pull.number !== args.gitMerge.number
      || pull.base !== args.gitMerge.base || link.baseSha !== args.gitMerge.head || pull.scope !== scopeRevision(audited)
      || deps.busy(audited, link.path))) {
      throw new RightRefusal('merge_binding', 'The checkout, scope or permission has changed since preparation.');
    }
    let record = stateGraph.get(`workflowChecks/${audited.id}`);
    let runs = deps.runsOf(audited.id);
    let proof = approval(audited, actor, args.gitMerge.head, record, runs, deps);
    checkPreparedReview({ graph: stateGraph, card: audited, runs, record, proof, grant, actor });
    proof.verification = verification(runs, record, proof, audited.id, history);
    return { project, audited, proof, actor };
  }

  function previous(repo, number) {
    for (let card of Object.values(stateGraph.get('workflowCards') ?? {})) {
      let match = card.metadata?.gitMerges?.find(item => item.repository === repo && item.number === number);
      if (match) return match;
    }
    return null;
  }

  function save(entry) {
    let path = `workflowCards/${entry.cardId}/metadata/gitMerges`;
    let rest = (stateGraph.get(path) ?? []).filter(item => item.repository !== entry.repository || item.number !== entry.number);
    stateGraph.commit([{ op: 'set', path, value: [...rest, entry] }], source, { durable: true });
  }

  // The last remote read before a decision. GitHub's merge call pins the head only, so main itself is compared here.
  async function checkMain(repo, base) {
    if (await github.mainTip(repo) !== base) {
      throw new RightRefusal('merge_base', 'The requested base is not the current commit of main. Update the PR, then test and audit its new head. No write submitted.');
    }
  }

  async function confirm(entry, pull, expected = null) {
    checkPull(pull, entry.repository, entry);
    let sha = pull.merge_commit_sha;
    if (pull.merged !== true || !sha || (expected && sha !== expected)
      || !isDeepStrictEqual(await github.parents(entry.repository, sha), [entry.base, entry.head])) {
      throw new RightRefusal('merge_unverified', 'Check the actual merge and both parents. Do not submit another write.');
    }
    let result = { ...entry, status: 'merged', sha, verifiedAt: now() };
    save(result);
    return { ok: true, gitMerge: result };
  }

  // Read the active project and GitHub PR, never a URL, directory or branch chosen by the caller.
  async function prepare(args, context) {
    let { cardId, runId, gitPrepare: request } = args;
    let { number, head, base, receipt } = request;
    let initial = structuredClone(participants(args, context));
    let { project, audited: card, actor } = initial;
    let repo = await repository(project.path);
    let grant = repo && await ruleOf(project, repo);
    if (!grant?.prepare || !grant.revision) {
      throw new RightRefusal('prepare_permission', 'Check the project origin, merge and PR preparation permissions.');
    }
    let pull = await github.pull(repo, number);
    checkPull(pull, repo, request);
    if (pull.merged || previous(repo, number)) {
      throw new RightRefusal('prepare_delivered', 'Reconcile the existing PR delivery before preparing anything.');
    }
    let link = await pullCheckout(card.projectId, project.path, pull.head.ref, head);
    if (!link || !await clean(link.path, head, base) || await repository(link.path) !== repo) {
      throw new RightRefusal('prepare_checkout', 'Use the unique clean linked checkout of the actual PR branch at the requested head.');
    }
    let prior = card.metadata.assignedCheckout;
    let target = { repository: repo, number, base, scope: scopeRevision(card) };
    if (prior && (!prior.pull || !isDeepStrictEqual(prior, { ...link, pull: { ...prior.pull, ...target } }))) {
      throw new RightRefusal('prepare_assigned', 'Do not replace an existing assignment or change its PR or scope.');
    }
    if (await repository(project.path) !== repo || !isDeepStrictEqual(await ruleOf(project, repo), grant)
      || !isDeepStrictEqual(await pullCheckout(card.projectId, project.path, pull.head.ref, head), link)
      || await repository(link.path) !== repo || !await clean(link.path, head, base)) {
      throw new RightRefusal('prepare_changed', 'Project permission or checkout changed during preparation.');
    }
    await checkMain(repo, base);
    let current = participants(args, context);
    let runs = deps.runsOf(cardId);
    if (!isDeepStrictEqual(current, initial) || previous(repo, number) || deps.busy(card, link.path)
      || worktree(card) || card.metadata.commitApproval || card.metadata.commitDecision || card.metadata.commitDecisionPending
      || (card.cwd && card.cwd !== project.path && card.cwd !== link.path)
      || runs.some(run => ['execute', 'audit'].includes(run.roleRouting?.stage ?? run.routing?.stage)
        && (!run.completedAt || run.workingDir !== link.path))) {
      throw new RightRefusal('prepare_busy', 'Preserve the current checkout, running work or pending delivery.');
    }

    let at = now();
    link.pull = prior?.pull ?? { ...target, actor, runId, at, document: grant.document, revision: grant.revision };
    let result = { ok: true, cardId, branch: link.branch, head };
    if (prior && !receipt) {
      return { ...result, receiptTarget: receiptTarget(card, runs), witness: grant.witness?.author ?? null,
        receiptId: prior.pull.receiptId ?? null };
    }
    let ops = [];
    if (receipt) {
      if (!prior) throw new RightRefusal('prepare_execution', 'Assign and inspect the checkout before importing tests.');
      let path = `workflowChecks/${cardId}`;
      let test = commandRunOn(history(), { commit: head, argv: ['npm', 'test'] });
      if (test && (test.commit !== head || test.exitReason !== 'success' || test.exitCode !== 0)) {
        throw new RightRefusal('merge_checks', 'Resolve the latest failed test operation first.');
      }
      let record = importTests({ graph: stateGraph, card, runs, receipt, grant, actor, runId, at, previous: stateGraph.get(path) });
      link.pull = { ...link.pull, receiptId: record.checks.tests.receiptId };
      ops.push({ op: 'set', path, value: record });
    }
    let updated = {
      ...card, cwd: link.path, version: (card.version ?? 0) + 1, updatedAt: at, updatedBy: actor,
      metadata: { ...card.metadata, assignedCheckout: link },
    };
    ops.push({ op: 'set', path: `workflowCards/${cardId}`, value: updated });
    stateGraph.commit(ops, source, { durable: true });
    return { ...result, receiptId: link.pull.receiptId ?? null, witness: grant.witness?.author ?? null };
  }

  async function deliver(args, context) {
    let { cardId, runId, gitMerge: request } = args;
    let { number, head, base } = request;
    let initial = participants(args, context);
    let { project, audited, actor } = initial;
    let repo = await repository(project.path);
    if (!repo) throw new RightRefusal('merge_origin', 'The registered project needs one matching GitHub origin for reads and writes.');
    let grant = await ruleOf(project, repo);
    if (!grant?.revision) throw new RightRefusal('merge_permission', 'No current project permission for merging this repository into main.');
    let prior = previous(repo, number);
    if (prior && (prior.cardId !== cardId || (prior.status !== 'refused'
      && (prior.head !== head || prior.base !== base || prior.auditCardId !== audited.id)))) {
      throw new RightRefusal('merge_conflict', 'Reconcile the existing PR delivery on its original card.');
    }
    if (prior?.status === 'refused' && prior.runId === runId) {
      throw new RightRefusal('merge_refused', 'Resolve the recorded GitHub refusal before a new turn retries.');
    }
    if (prior?.status === 'merged') return { ok: true, gitMerge: prior };
    // Once submitted, this is only a reconciliation. Tests and tasks can age out after the durable decision.
    if (prior?.status === 'submitted') return confirm(prior, await github.pull(repo, number));
    let binding = initial.audited.metadata.assignedCheckout?.pull;
    let { proof } = evidence(args, initial, grant, repo);
    let revision = await revisionOf(audited);
    let dir = workingDir(audited);
    let paths = worktree(audited)?.shared ? revision?.paths ?? [] : null;
    if (revision?.commit !== head || revision.key !== proof.artifactRevision || revision.dirty
      || !await clean(dir, head, base, paths)) {
      throw new RightRefusal('merge_revision', 'Use a clean full checkout of the reviewed PR head containing the base and no prohibited files.');
    }
    let pull = await github.pull(repo, number);
    checkPull(pull, repo, request);
    if (await repository(project.path) !== repo || !isDeepStrictEqual(await ruleOf(project, repo), grant)) {
      throw new RightRefusal('merge_permission', 'The project origin or permission changed while checking the PR.');
    }
    if (binding && (pull.head.ref !== audited.metadata.assignedCheckout.branch || await repository(dir) !== repo
      || (await revisionOf(audited))?.commit !== head || !await clean(dir, head, base))) {
      throw new RightRefusal('merge_binding', 'The prepared checkout no longer matches the PR.');
    }
    if (!pull.merged) await checkMain(repo, base);
    let current = evidence(args, participants(args, context), grant, repo);
    if (current.actor !== actor || !isDeepStrictEqual(current.project, project)
      || !isDeepStrictEqual(current.audited.metadata.assignedCheckout?.pull, binding)
      || !isDeepStrictEqual(current.proof, proof) || workingDir(current.audited) !== dir
      || previous(repo, number) !== prior) {
      throw new RightRefusal('merge_changed', 'Delivery or its authorization changed during the request. Inspect the recorded outcome.');
    }
    let entry = { repository: repo, ...request, cardId, runId, actor, auditId: proof.id,
      verification: proof.verification, permission: grant.document, revision: grant.revision, at: now(), status: 'submitted' };
    if (pull.merged) return confirm(entry, pull);
    // Commit synchronously before the effect. A concurrent call or a new service after a crash can only reconcile.
    save(entry);
    let answer;
    try {
      answer = await github.merge(repo, number, head);
    } catch (error) {
      if (error instanceof RightRefusal && ['gh_missing', 'github_denied', 'github_refused'].includes(error.code)) {
        save({ ...entry, status: 'refused', reason: error.code });
        throw error;
      }
      throw new RightRefusal('merge_unknown', 'GitHub did not confirm the merge. Repeat this same request to read the outcome only.');
    }
    if (answer?.merged !== true || !answer.sha) {
      throw new RightRefusal('merge_unverified', 'No confirmed merge SHA. Reconcile this request before continuing.');
    }
    return confirm(entry, await github.pull(repo, number), answer.sha);
  }

  return async function merge(args, context) {
    let call = { ...args, action: 'commit_card' };
    let preparing = validGitPrepareCall(call);
    if (Object.hasOwn(args, 'action') || (!preparing && !validGitMergeCall(call))
      || ![args.cardId, args.runId, preparing ? args.cardId : args.gitMerge.auditCardId].every(isRecordId)) {
      return { ok: false, error: 'invalid_git_merge', cardId: args.cardId };
    }
    try {
      if (preparing) return await prepare({ ...args, gitPrepare: { ...args.gitPrepare } }, context);
      return await deliver({ ...args, gitMerge: { ...args.gitMerge } }, context);
    } catch (error) {
      return error instanceof RightRefusal ? { ok: false, error: error.code, reason: error.message, cardId: args.cardId }
        : { ok: false, error: 'merge_unavailable', reason: 'Could not verify delivery. Inspect project access and reconcile any submitted merge.', cardId: args.cardId };
    }
  };
}
