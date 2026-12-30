// One explicit form of commit_card. No scheduled write: even recovery reads the pull before it decides anything.
import { isDeepStrictEqual } from 'node:util';
import { commandRunOn } from '../../packages/agent-pool-mcp/src/operations/checkout-commit.js';
import { validGitMergeCall } from '../../packages/agent-pool-mcp/src/runner/read-only-calls.js';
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
import { cleanReviewedCommit } from './workflow-board-probes.js';
import { independentReviewer } from './workflow-commit-gate.js';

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
  if (pull.base.sha !== request.base || pull.state !== 'open' || pull.draft !== false || pull.merged !== false
    || pull.mergeable !== true || pull.mergeable_state !== 'clean' || pull.auto_merge) {
    throw new RightRefusal('merge_pending', 'Check the current main SHA, PR readiness, required checks and protections. No write submitted.');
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
    if (!linked(card, audited)) throw new RightRefusal('merge_link', 'Name this card or a directly related card in the same project.');
    return { project, audited, actor };
  }

  function evidence(args, { project, audited, actor }) {
    let record = stateGraph.get(`workflowChecks/${audited.id}`);
    let runs = deps.runsOf(audited.id);
    let proof = approval(audited, actor, args.gitMerge.head, record, runs, deps);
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
    let { proof } = evidence(args, initial);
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
    let current = evidence(args, participants(args, context));
    if (current.actor !== actor || !isDeepStrictEqual(current.project, project)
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
    if (Object.hasOwn(args, 'action') || !validGitMergeCall({ ...args, action: 'commit_card' })
      || ![args.cardId, args.runId, args.gitMerge.auditCardId].every(isRecordId)) {
      return { ok: false, error: 'invalid_git_merge', cardId: args.cardId };
    }
    try {
      return await deliver({ ...args, gitMerge: { ...args.gitMerge } }, context);
    } catch (error) {
      return error instanceof RightRefusal ? { ok: false, error: error.code, reason: error.message, cardId: args.cardId }
        : { ok: false, error: 'merge_unavailable', reason: 'Could not verify delivery. Inspect project access and reconcile any submitted merge.', cardId: args.cardId };
    }
  };
}
