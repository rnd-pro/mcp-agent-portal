// Owner-assigned project checkouts are never registered for managed worktree cleanup.
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { claimPaths } from './shared-copy/claim-paths.js';
import { commonGitDir, isCheckoutOf } from './card-worktree-location.js';
import { copiesOf } from './shared-copy/copy-limit.js';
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

/**
 * An existing Git worktree assigned by the owner. A remote URL alone has no authority.
 * @param {string} projectId
 * @param {string} root registered checkout
 * @param {string} dir assigned checkout
 * @returns {Promise<object|null>}
 */
export async function linkedCheckout(projectId, root, dir) {
  if (!projectId || !root || !dir || root === dir) return null;
  let path = await realpath(dir).catch(() => null);
  if (!path || path !== dir) return null;
  let copies = await copiesOf(root).catch(() => []);
  let copy = copies.slice(1).find(item => item.path === path);
  if (!copy?.head || !copy.branch || copy.branch !== await branchOf(dir)) return null;
  let common = await commonGitDir(root);
  if (!common || common !== await commonGitDir(dir)) return null;
  return { projectId, root, path, common, branch: copy.branch, baseSha: copy.head };
}

/**
 * Resolve a read-only PR checkout from Git, without accepting a directory from a caller.
 * @param {string} projectId
 * @param {string} root
 * @param {string} branch current remote PR branch
 * @param {string} head expected commit
 * @returns {Promise<object|null>}
 */
export async function pullCheckout(projectId, root, branch, head) {
  if (!projectId || !branch || branch === 'main') return null;
  let copies = (await copiesOf(root)).slice(1).filter(copy => copy.branch === branch);
  let [copy] = copies;
  if (copies.length !== 1 || copy.head !== head || copy.path === root
    || await realpath(copy.path) !== copy.path || !await isCheckoutOf(root, copy.path, branch)
    || await openOperation(copy.path)) return null;
  return { projectId, root, path: copy.path, common: await commonGitDir(root), branch, baseSha: head };
}

/**
 * The branch may have advanced by the reviewed commit during receipt recovery.
 * @param {object} link
 * @param {string} head
 * @returns {Promise<boolean>}
 */
export async function matchesCheckout(link, head) {
  if (!link) return true;
  if (link.pull) {
    let current = await pullCheckout(link.projectId, link.root, link.branch, head).catch(() => null);
    return Boolean(current && current.common === link.common && current.path === link.path && head === link.baseSha);
  }
  let current = await linkedCheckout(link.projectId, link.root, link.path);
  return Boolean(current && current.common === link.common && current.branch === link.branch && current.baseSha === head);
}

// The caller may add a clean file to its next handoff. Existing changes outside
// the assignment belong to someone else, including staged and untracked work.
export async function assignedFileProblem(link, files) {
  if (link.pull) return 'The delivery checkout is read-only.';
  let dir = link.path;
  if (!await matchesCheckout(link, link.baseSha)) return 'The assigned checkout changed.';
  if (files.some(file => path.isAbsolute(file) || file.startsWith(':') || file.includes('\\')
    || file.split('/').some(part => !part || ['.', '..', '.git'].includes(part.toLowerCase())))) {
    return 'Name exact paths relative to the assigned checkout.';
  }
  let { problem } = await claimPaths(dir, files);
  if (problem) return problem;
  for (let file of files) {
    let stat = await lstat(path.join(dir, file)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (stat && !stat.isFile()) return `${file} is not a regular file.`;
  }
  let changed = await changedOf(dir, files);
  return changed.length ? `Unassigned changes in ${changed.join(', ')}.` : null;
}

async function indexClear(dir, paths, base) {
  let result = await plainGitOver(['diff', '--cached', '--quiet', base], paths, dir, { env: { GIT_LITERAL_PATHSPECS: '1' } });
  return result.ok;
}

export async function assignedReviewTarget(dir, paths, scope, link) {
  if (link?.pull) return { reason: 'The delivery checkout is read-only.' };
  if (!dir || !Array.isArray(paths) || !paths.length || paths.some(file => !scope.includes(file))) {
    return { reason: 'review requires the registered project and exact files declared on this card' };
  }
  if (link && (link.path !== dir || !await matchesCheckout(link, link.baseSha))) {
    return { reason: 'the assigned project worktree, branch or base changed since assignment' };
  }
  let root = await plainGit(['rev-parse', '--show-toplevel'], dir);
  if (!root.ok || await realpath(root.stdout.trim()) !== await realpath(dir)) return { reason: 'expected a Git project root' };
  let operation = await openOperation(dir);
  if (operation) return { reason: `${operation} is in progress in the project directory` };
  let branch = await branchOf(dir);
  if (!branch) return { reason: 'check out a development branch before review' };
  let revision = await workingRevision(dir);
  if (link && (branch !== link.branch || revision?.sha !== link.baseSha)) return { reason: 'the assigned checkout changed' };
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

export async function assignedRevision(dir, approval, cardId, link) {
  let current = await workingRevision(dir);
  if (link && (link.baseSha !== approval.baseSha || link.branch !== approval.targetBranch
    || !await matchesCheckout(link, current?.sha))) return null;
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
  if (target.link && (target.link.path !== dir || target.link.baseSha !== baseSha || target.link.branch !== branch)) {
    return { ok: false, reason: 'the reviewed worktree no longer matches the assignment' };
  }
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
        || !await matchesCheckout(target.link, baseSha)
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
