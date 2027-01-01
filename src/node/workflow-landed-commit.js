import { plainGit } from './git-command.js';
import { NO_CONTENT_REVISION } from './project-graph/content-revision.js';
import { independentReviewer, missingCommitChecks } from './workflow-commit-gate.js';
import { scopeRevision } from './owner-controls/independent-audit.js';
import { treeDiffersOnlyAtPins } from './workflow-commit-submodules.js';

const FULL_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

/**
 * The approved commit of a card that already landed, once the card's files are empty again. Every condition is read
 * from recorded facts or proven in Git: the commit is recorded under this approval, the approval named a revision an
 * independent audit passed before the review, the current revision is empty, the checkout is on its branch, the approved
 * commit holds the approved tree apart from its submodule pins, and the commit is delivered (to the target base for an
 * own worktree). A later commit of another card to the same file does not change that proof.
 * The caller keeps its checks on the current audit, the scope, the hold and the card version.
 * @param {{ card: object, wt: { path: string, branch: string, baseRef?: string|null, baseSha?: string|null, shared?: boolean }, revision: string|null, runs: object[], entries: object[], approvalId: string|null, manifestOk: boolean }} input
 * @returns {Promise<string|null>} the commit, or null when the approval does not prove it
 */
export async function landedApprovalCommit({ card, wt, revision, runs, entries, approvalId, manifestOk }) {
  let approval = card.metadata?.commitApproval;
  if (!approval || !wt?.branch || !manifestOk || !revision || revision !== NO_CONTENT_REVISION
    || revision === approval.artifactRevision) return null;
  let sha = approval.committedSha;
  if (!FULL_SHA.test(sha ?? '') || !entries.some(entry => entry.sha === sha && entry.approvalId === approvalId)) return null;
  if (approval.targetBranch !== wt.baseRef || missingCommitChecks(approval).length) return null;
  if (!passedBeforeReview(card, runs, approval)) return null;
  if (!await delivered(wt, approval, sha)) return null;
  return sha;
}

// A completed audit run of the card passed the approval's revision, on the current scope, before the review.
function passedBeforeReview(card, runs, approval) {
  let scope = scopeRevision(card);
  return runs.some(run => {
    let stage = run.roleRouting?.stage ?? run.routing?.stage;
    let reviewed = run.auditRevision;
    return stage === 'audit' && run.status === 'completed' && reviewed?.artifactRevision === approval.artifactRevision
      && reviewed.scopeRevision === scope && Number.isFinite(Number(reviewed.passedAt))
      && Number(reviewed.passedAt) <= Number(approval.reviewedAt) && independentReviewer(card, run.leaseOwner);
  });
}

async function delivered(wt, approval, sha) {
  let branch = await plainGit(['symbolic-ref', '--short', 'HEAD'], wt.path);
  if (!branch.ok || branch.stdout.trim() !== wt.branch) return false;
  let inBranch = await plainGit(['merge-base', '--is-ancestor', sha, 'HEAD'], wt.path, { keepShallow: true });
  if (!inBranch.ok) return false;
  let tree = await plainGit(['rev-parse', `${sha}^{tree}`], wt.path, { keepShallow: true });
  if (!tree.ok) return false;
  let pinPaths = (approval.submodules ?? []).map(sub => sub.path);
  if (!await treeDiffersOnlyAtPins(wt.path, approval.stagedTree, tree.stdout.trim(), pinPaths)) return false;
  if (wt.shared) return true;
  if (!wt.baseSha) return false;
  let inTarget = await plainGit(['merge-base', '--is-ancestor', sha, wt.baseSha], wt.path, { keepShallow: true });
  let noFurther = await plainGit(['merge-base', '--is-ancestor', 'HEAD', wt.baseSha], wt.path, { keepShallow: true });
  return inTarget.ok && noFurther.ok;
}
