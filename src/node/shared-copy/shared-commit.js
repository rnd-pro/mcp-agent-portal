// Review and commit of one card in a shared copy. The new commit is the present commit of the branch with only the reviewed
// paths replaced, so it cannot carry or undo the work of another card. The index of the copy is never used: the commit is
// staged on an index of its own, also for the hooks of the repository.
import { plainGit } from '../git-command.js';
import { commitStaged, sameFileSet, withScratchIndex } from '../workflow-commit-changes.js';
import { cardAlias, commitMessageRefusal, missingCommitChecks, reviewCardCommit, reviewedCommitMessage } from '../workflow-commit-gate.js';
import { watchHeldFiles } from './commit-hooks.js';
import { changedIn, commitAt, heldAt, refreshIndex, saveState, stageOnly, withCopyLock } from './copy-files.js';

const LITERAL = { GIT_LITERAL_PATHSPECS: '1' };

/**
 * @typedef {object} SharedApproval the approval of workflow-commit-gate.js
 * @property {string} baseSha
 * @property {string} stagedTree
 * @property {string[]} paths
 */

/**
 * Why the reviewed list does not fit the files the card holds, or null.
 * @param {string} dir
 * @param {string[]} held
 * @param {string[]} manifest
 * @returns {Promise<string|null>}
 */
async function manifestProblem(dir, held, manifest) {
  let foreign = manifest.filter(file => !held.includes(file));
  if (foreign.length) return `the card does not hold ${foreign.join(', ')}`;
  let changed = new Set(await changedIn(dir));
  let left = held.filter(file => changed.has(file) && !manifest.includes(file));
  return left.length ? `the card changed ${left.join(', ')}, which the reviewed list leaves out; undo the change or add the file` : null;
}

/**
 * The /commit review of a card in the shared copy.
 * @param {Parameters<typeof reviewCardCommit>[0] & { held: string[] }} input `held`: the paths the card holds
 * @returns {ReturnType<typeof reviewCardCommit>}
 */
export async function reviewSharedCommit({ held, ...input }) {
  return withCopyLock(input.worktreePath, async () => {
    let problem = Array.isArray(input.manifest) ? await manifestProblem(input.worktreePath, held, input.manifest) : null;
    if (problem) return { ok: false, committable: false, revalidate: true, reason: problem };
    return reviewCardCommit({ ...input, isShared: true });
  });
}

function sameContent(left, right) {
  return [...left].every(([file, value]) => right.get(file) === value);
}

/**
 * Why an approval does not hold on the present commit, or null. Commits that came in between do not matter when none of them
 * touched a reviewed path: the reviewed files then replace the same content.
 * @param {string} dir
 * @param {SharedApproval} approval
 * @param {string} head
 * @returns {Promise<string|null>}
 */
export async function carryRefusal(dir, approval, head) {
  if (approval.baseSha === head) return null;
  let follows = await plainGit(['merge-base', '--is-ancestor', approval.baseSha, head], dir, { keepShallow: true });
  if (!follows.ok) return `the branch no longer contains the reviewed base ${approval.baseSha}`;
  let touching = await plainGit(['rev-list', '--full-history', '-1', `${approval.baseSha}..${head}`, '--', ...approval.paths], dir, { env: LITERAL, keepShallow: true });
  if (!touching.ok) return 'the commits after the reviewed base cannot be read';
  let commit = touching.stdout.trim();
  if (commit) return `commit ${commit} changed a reviewed file after the review`;
  let isSame = sameContent(await heldAt(dir, approval.baseSha, approval.paths), await heldAt(dir, head, approval.paths));
  return isSame ? null : 'a reviewed file has another base than at the review';
}

/**
 * The commit that already landed for an approval: the process may have ended before it was recorded, and others may have
 * committed since.
 * @param {string} dir
 * @param {SharedApproval} approval
 * @param {string} cardId
 * @returns {Promise<string|null>}
 */
export async function landedCommit(dir, approval, cardId) {
  if (!approval?.baseSha || !approval.stagedTree || !approval.paths?.length) return null;
  // A hook may have changed the message, but the board made the trailer, and the content decides.
  let trailer = `Card: ${cardAlias(cardId)}`;
  let log = await plainGit(['log', '-z', '--first-parent', '--format=%H%x01%B', `${approval.baseSha}..HEAD`], dir, { timeout: 30_000, keepShallow: true });
  if (!log.ok) return null;
  for (let entry of log.stdout.split('\0').filter(Boolean)) {
    let [sha, body] = entry.split('\x01');
    if (!body?.split('\n').some(line => line.trim() === trailer)) continue;
    let names = await plainGit(['diff-tree', '-r', '-z', '--name-only', '--no-renames', '--no-commit-id', `${sha}^`, sha], dir);
    if (!names.ok || !sameFileSet(names.stdout.split('\0').filter(Boolean), approval.paths)) continue;
    if (sameContent(await heldAt(dir, approval.stagedTree, approval.paths), await heldAt(dir, sha, approval.paths))) return sha;
  }
  return null;
}

/**
 * Commits exactly the approved files of a card, or refuses with the reason. A commit that already landed is returned as it is.
 * @param {{ worktreePath: string, branch: string, approval: any, cardId: string, title?: string|null,
 *   claims: () => import('./commit-hooks.js').HeldPath[], isRunning: (cardId: string) => boolean, now: () => number }} input
 *   `claims`: the paths all cards hold
 * @returns {Promise<{ ok: boolean, committed: boolean, sha?: string, paths?: string[], reason?: string, revalidate?: boolean, carriedFrom?: string,
 *   hookChanges?: import('./commit-hooks.js').HookChange[], unsaved?: string[], saved?: string|null }>}
 *   `hookChanges`: held files the hooks of the repository changed; `unsaved`: changed paths Git could not save before the commit
 */
export async function commitSharedManifest({ worktreePath: dir, branch, approval, cardId, title = null, claims, isRunning, now }) {
  let refuse = (reason, revalidate = false) => ({ ok: false, committed: false, reason, revalidate });
  if (!approval) return refuse('no commit approval recorded; review the change first', true);
  let missing = missingCommitChecks(approval);
  if (missing.length) return refuse(`required /commit checks missing: ${missing.join(', ')}`, true);
  let messageProblem = commitMessageRefusal(approval.message, title);
  if (messageProblem) return refuse(messageProblem, true);
  return withCopyLock(dir, async () => {
    let current = await plainGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], dir);
    if (current.stdout.trim() !== branch) return refuse(`the shared copy is on ${current.stdout.trim() || 'no branch'} instead of ${branch}`);
    let landed = await landedCommit(dir, approval, cardId);
    if (landed) {
      await refreshIndex(dir, approval.paths);
      return { ok: true, committed: true, sha: landed, paths: approval.paths };
    }
    let held = claims();
    let problem = await manifestProblem(dir, held.filter(claim => claim.cardId === cardId).map(claim => claim.path), approval.paths);
    if (problem) return refuse(problem, true);
    let head = await commitAt(dir);
    let drift = await carryRefusal(dir, approval, head);
    if (drift) return refuse(`${drift}; revalidate before commit`, true);
    // A hook of the repository may rewrite files on disk, also those of other cards.
    let { commit: saved, unsaved } = await saveState(dir, now());
    let undoHooks = await watchHeldFiles(dir, { claims: held, isRunning, source: saved ?? head, unsaved, now });
    let scratch = await withScratchIndex(dir, async env => {
      let staged = await stageOnly(dir, approval.paths, env);
      if (!staged.ok) return refuse(staged.reason, staged.revalidate);
      if (!sameContent(await heldAt(dir, approval.stagedTree, approval.paths), await heldAt(dir, staged.tree, approval.paths))) {
        return refuse('the content changed after the approval; revalidate before commit', true);
      }
      return commitStaged(dir, { message: reviewedCommitMessage(approval, cardId), tree: staged.tree, branch, env });
    }, { fromHead: true });
    if (!scratch.ok) return refuse(scratch.reason);
    let commit = scratch.value;
    let outcome = { hookChanges: await undoHooks(), unsaved, saved };
    if (!commit.ok || !commit.sha) return { ...commit, ...outcome };
    await refreshIndex(dir, approval.paths);
    return {
      ...outcome,
      ok: true,
      committed: true,
      sha: commit.sha,
      paths: approval.paths,
      ...(approval.baseSha === head ? {} : { carriedFrom: approval.baseSha }),
    };
  });
}
