// Delivery in the registered project directory. Never register this directory for worktree cleanup.
import { realpath } from 'node:fs/promises';
import { plainGit, plainGitOver } from './git-command.js';
import { workingContentRevision, workingRevision } from './project-graph/technical-context.js';
import { commitStaged, sameFileSet, withScratchIndex } from './workflow-commit-changes.js';
import { missingCommitChecks, reviewedCommitMessage, verifyStoredCommitApproval } from './workflow-commit-gate.js';
import { publishedPinRefusal } from './workflow-submodule-history.js';
import { openOperation } from './shared-copy/copies-report.js';
import { changedOf, stageOnly, withCopyLock } from './shared-copy/copy-files.js';

async function branchOf(dir) {
  let ref = await plainGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], dir);
  return ref.ok && /^(?:feat|feature|fix|bugfix|chore|refactor|test|docs|dev)\/.+/.test(ref.stdout.trim())
    ? ref.stdout.trim() : null;
}

async function indexClear(dir, paths, base) {
  let result = await plainGitOver(['diff', '--cached', '--quiet', base], paths, dir, { env: { GIT_LITERAL_PATHSPECS: '1' } });
  return result.ok;
}

export async function assignedReviewTarget(dir, paths, scope) {
  if (!dir || !Array.isArray(paths) || !paths.length || paths.some(file => !scope.includes(file))) {
    return { reason: 'review requires the registered project and exact files declared on this card' };
  }
  let root = await plainGit(['rev-parse', '--show-toplevel'], dir);
  if (!root.ok || await realpath(root.stdout.trim()) !== await realpath(dir)) return { reason: 'expected a Git project root' };
  let operation = await openOperation(dir);
  if (operation) return { reason: `${operation} is in progress in the project directory` };
  let branch = await branchOf(dir);
  if (!branch) return { reason: 'check out a development branch before review' };
  let revision = await workingRevision(dir);
  if (!revision || !await indexClear(dir, paths, revision.sha)) return { reason: 'reviewed paths already staged or unreadable' };
  if (!sameFileSet(paths, await changedOf(dir, scope))) {
    return { reason: 'include all changed files declared on the card in one review' };
  }
  return { assigned: true, path: dir, branch, baseRef: branch, baseSha: revision.sha, revision: revision.key };
}

export async function reusableReview(target, approval, manifest, message, audit) {
  if (approval?.assigned?.path !== target.path || approval.targetBranch !== target.branch
    || approval.baseSha !== target.baseSha || approval.committedSha || missingCommitChecks(approval).length
    || String(message?.subject ?? '').trim() !== approval.message.subject || String(message.body ?? '').trim() !== approval.message.body) return false;
  return !await verifyStoredCommitApproval({ worktreePath: target.path, approval, manifest, audit, revision: target.revision })
    && !await publishedPinRefusal(target.path, approval);
}

export async function assignedRevision(dir, approval, cardId) {
  let current = await workingRevision(dir);
  if (!current || current.sha === approval.baseSha) return current?.key ?? null;
  let log = await plainGit(['log', '-1', '--format=%P%x00%T%x00%B'], dir);
  let [parent, tree, body] = log.stdout.split('\0');
  if (log.ok && parent === approval.baseSha && tree === approval.stagedTree
    && body?.trim() === reviewedCommitMessage(approval, cardId).trim()
    && await branchOf(dir) === approval.targetBranch && approval.assigned.contentKey
    && await workingContentRevision(dir, approval.baseSha) === approval.assigned.contentKey) return approval.artifactRevision;
  return current.key;
}

// Two-tree merge under Git's own index lock. Only entries matching the old tree
// advance. An overlapping staged edit causes a refusal. No working file is written.
export async function reconcileAssignedIndex(dir, approval, sha) {
  if (await indexClear(dir, approval.paths, sha)) return null;
  if (!await indexClear(dir, approval.paths, approval.baseSha)
    || await branchOf(dir) !== approval.targetBranch
    || (await plainGit(['rev-parse', 'HEAD'], dir)).stdout.trim() !== sha) {
    return 'the commit landed but the branch or staged files changed; inspect the index';
  }
  let merge = await plainGit(['read-tree', '-i', '-m', approval.baseSha, sha], dir);
  return merge.ok ? null : `the commit landed but Git could not reconcile the index: ${merge.stderr.trim()}`;
}

export async function commitAssigned(target, approval, cardId, stillCurrent) {
  let { path: dir, branch } = target;
  let { paths, baseSha } = approval;
  let refusal = await publishedPinRefusal(dir, approval);
  if (refusal) return { ok: false, reason: refusal };
  return withCopyLock(dir, async () => {
    let scratch = await withScratchIndex(dir, async env => {
      let staged = await stageOnly(dir, paths, env);
      if (!staged.ok) return staged;
      let operation = await openOperation(dir);
      if (operation) return { ok: false, reason: `${operation} is in progress in the project directory` };
      if (staged.tree !== approval.stagedTree || await branchOf(dir) !== branch
        || (await workingRevision(dir))?.key !== approval.artifactRevision
        || !await indexClear(dir, paths, baseSha) || !stillCurrent()) {
        return { ok: false, reason: 'the card, checkout or index changed after review' };
      }
      return commitStaged(dir, {
        branch, expectedParent: baseSha, env, tree: staged.tree, exactMessage: true,
        message: reviewedCommitMessage(approval, cardId),
      });
    }, { fromHead: true });
    if (!scratch.ok || !scratch.value.ok) return scratch.ok ? scratch.value : scratch;
    let reason = await reconcileAssignedIndex(dir, approval, scratch.value.sha);
    if (reason) return { ok: false, committed: true, reason };
    return { ...scratch.value, paths };
  });
}
