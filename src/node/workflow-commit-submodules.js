import { existsSync } from 'node:fs';
import path from 'node:path';
import { git } from './git-command.js';
import { isCommitForbiddenPath } from './workflow-commit-policy.js';
import {
  changedPaths, sameFileSet, scratchTreeOf, stagedPaths, stageManifest, withIndexRollback,
} from './workflow-commit-changes.js';
import { PLAIN_HISTORY, droppedCommits, pinRangeRefusal } from './workflow-submodule-history.js';

// Submodules of a card worktree. A dirty submodule names each changed file as `<submodule>/<file>`; a submodule
// path alone is listed for a clean submodule whose pin moves or for its removal, and a submodule without a checkout
// is refused. The submodule's own changed content commits first (in its repository, detached), then the parent
// records the new pin. The review reads the submodule's tree on a scratch index, so a review changes no index of a
// submodule or of the parent; the approval keeps that tree for the commit.

const GITLINK_MODE = '160000';

function hasCheckout(dir) {
  return existsSync(path.join(dir, '.git'));
}

/**
 * @param {string} worktreePath
 * @param {string[]} paths
 * @param {Record<string, string>} [env] index selection, for example GIT_INDEX_FILE of a scratch copy
 * @returns {Promise<{ ok: boolean, paths?: string[], reason?: string }>} the submodule paths among the given paths
 */
export async function gitlinksOf(worktreePath, paths, env = null) {
  if (!paths.length) return { ok: true, paths: [] };
  let res = await git(['ls-files', '--stage', '-z', '--', ...paths], worktreePath, { timeout: 10_000, env });
  if (!res.ok) return { ok: false, reason: `git ls-files failed: ${(res.stderr || '').trim()}` };
  let links = res.stdout.split('\0').filter(line => line.startsWith(`${GITLINK_MODE} `))
    .map(line => line.slice(line.indexOf('\t') + 1));
  return { ok: true, paths: links };
}

function ancestorDirs(file) {
  let parts = file.split('/');
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
}

/**
 * A manifest path inside a submodule names that submodule's file. The parent records the submodule once, so its
 * path is returned in place of the file, and the file is kept per submodule for the content review.
 * @param {string} worktreePath
 * @param {string[]} manifest
 * @returns {Promise<{ ok: boolean, reason?: string, paths: string[], named: Record<string, string[]> }>}
 */
export async function splitSubmoduleManifest(worktreePath, manifest) {
  let links = await gitlinksOf(worktreePath, [...new Set(manifest.flatMap(ancestorDirs))]);
  if (!links.ok) return { ok: false, reason: links.reason, paths: [], named: {} };
  let linkSet = new Set(links.paths);
  let nested = await untrackedRepositories(worktreePath, manifest, linkSet);
  if (!nested.ok) return { ok: false, reason: nested.reason, paths: [], named: {} };
  if (nested.dirs.length) {
    return {
      ok: false,
      reason: `${nested.dirs.join(', ')} is a git repository the parent does not record as a submodule; add it with git submodule add first`,
      paths: [],
      named: {},
    };
  }
  let paths = new Set();
  let named = {};
  for (let entry of manifest) {
    let link = ancestorDirs(entry).find(dir => linkSet.has(dir));
    if (!link) {
      paths.add(entry);
      continue;
    }
    paths.add(link);
    named[link] = [...(named[link] ?? []), entry.slice(link.length + 1)];
  }
  return { ok: true, paths: [...paths], named };
}

// git status lists an untracked repository as one `dir/` entry, which no manifest path matches, so a manifest that names
// it would read as nothing to commit. This pre-check is the only rule that sees that case; the staged-index rule in the
// gate sees every other unrecorded repository.
async function untrackedRepositories(worktreePath, manifest, linkSet) {
  if (!manifest.length) return { ok: true, dirs: [] };
  let res = await git(['ls-files', '--others', '--directory', '--exclude-standard', '-z', '--', ...manifest], worktreePath, { timeout: 10_000 });
  if (!res.ok) return { ok: false, reason: `git ls-files failed: ${(res.stderr || '').trim()}` };
  let dirs = res.stdout.split('\0').filter(entry => entry.endsWith('/')).map(entry => entry.slice(0, -1))
    .filter(dir => !linkSet.has(dir) && hasCheckout(path.join(worktreePath, dir)));
  return { ok: true, dirs };
}

async function committedPin(worktreePath, linkPath) {
  let res = await git(['ls-tree', '-z', 'HEAD', '--', linkPath], worktreePath, { timeout: 10_000 });
  if (!res.ok) return { ok: false, reason: `cannot read the committed pin of submodule ${linkPath}: ${(res.stderr || '').trim()}` };
  let match = res.stdout.split('\0').find(Boolean)?.match(/^(\d+) \S+ ([0-9a-f]+)\t/);
  return { ok: true, pin: match && match[1] === GITLINK_MODE ? match[2] : null };
}

// A pin that differs from the checked-out HEAD moves the pin to commits that are not in the manifest's content
// review; their files are listed for the reviewer, and forbidden ones refuse the review. The earlier pin is the one
// the parent commits (HEAD), so the result does not depend on whether the new pin is staged. A submodule that the
// parent does not yet commit (from is null) brings its whole content, so every file of its HEAD is listed.
async function pinMoveOf(worktreePath, linkPath, repoRoot) {
  let dir = path.join(worktreePath, linkPath);
  if (!hasCheckout(dir)) return { ok: true, pinMove: null };
  let head = await git(['rev-parse', 'HEAD'], dir, { timeout: 5000 });
  if (!head.ok) return { ok: false, reason: `cannot read the HEAD of submodule ${linkPath}` };
  let earlier = await committedPin(worktreePath, linkPath);
  if (!earlier.ok) return { ok: false, reason: earlier.reason };
  let to = head.stdout.trim();
  let from = earlier.pin;
  if (from === to) return { ok: true, pinMove: null };
  let range = from
    ? await git(['diff', '--no-renames', '--name-only', '-z', from, to], dir, { timeout: 10_000, env: PLAIN_HISTORY })
    : await git(['ls-tree', '-r', '--name-only', '-z', to], dir, { timeout: 10_000, env: PLAIN_HISTORY });
  let span = from ? `the range ${from}..${to} of submodule ${linkPath}` : `the content of new submodule ${linkPath} at ${to}`;
  if (!range.ok) return { ok: false, reason: `cannot read ${span}: ${(range.stderr || '').trim()}` };
  let files = range.stdout.split('\0').filter(Boolean);
  if (!from) {
    let forbidden = files.filter(isCommitForbiddenPath);
    if (forbidden.length) return { ok: false, reason: `forbidden paths in ${span}: ${forbidden.join(', ')}` };
    return { ok: true, pinMove: { path: linkPath, from, to, paths: files } };
  }
  let refusal = await pinRangeRefusal({ repoRoot, linkPath, dir, from, to, files });
  if (refusal) return { ok: false, reason: refusal };
  let dropped = await droppedCommits(dir, from, to);
  if (!dropped.ok) return { ok: false, reason: `cannot read the commits that ${span} drops: ${dropped.detail}` };
  return {
    ok: true,
    pinMove: {
      path: linkPath, from, to, paths: files,
      ...(dropped.commits.length ? { rewind: true, dropped: dropped.commits } : {}),
    },
  };
}

async function reviewSubmodule(worktreePath, linkPath, named, repoRoot) {
  let dir = path.join(worktreePath, linkPath);
  if (existsSync(dir) && !hasCheckout(dir)) {
    return {
      ok: false,
      reason: `submodule ${linkPath} is not checked out, so its pin change cannot be reviewed; check it out and review again`,
    };
  }
  let changed = hasCheckout(dir) ? await changedPaths(dir) : { ok: true, entries: [] };
  if (!changed.ok) return { ok: false, reason: `git status failed in submodule ${linkPath}: ${changed.detail}` };
  let changedFiles = changed.entries.map(entry => entry.path);
  let unnamed = changedFiles.filter(file => !named.includes(file));
  if (unnamed.length) {
    return {
      ok: false,
      reason: `submodule ${linkPath} has changed files the manifest does not name: ${unnamed.map(file => `${linkPath}/${file}`).join(', ')}`,
    };
  }
  let unchanged = named.filter(file => !changedFiles.includes(file));
  if (unchanged.length) {
    return { ok: false, reason: `the manifest lists unchanged paths in submodule ${linkPath}: ${unchanged.map(file => `${linkPath}/${file}`).join(', ')}` };
  }
  let move = await pinMoveOf(worktreePath, linkPath, repoRoot);
  if (!move.ok) return { ok: false, reason: move.reason };
  if (!changedFiles.length) return { ok: true, submodule: null, pinMove: move.pinMove };
  let paths = changedFiles;
  let nested = await gitlinksOf(dir, paths);
  if (!nested.ok) return { ok: false, reason: nested.reason };
  if (nested.paths.length) {
    return { ok: false, reason: `submodule ${linkPath} has changed nested submodules (${nested.paths.join(', ')}); commit them in their own repository first` };
  }
  let forbidden = paths.filter(isCommitForbiddenPath);
  if (forbidden.length) return { ok: false, reason: `forbidden paths in submodule ${linkPath}: ${forbidden.join(', ')}` };
  let preStaged = await stagedPaths(dir);
  if (!preStaged.ok) return { ok: false, reason: `git diff --cached failed in submodule ${linkPath}: ${preStaged.detail}` };
  if (preStaged.paths.length) {
    return { ok: false, reason: `unexpected staged files in submodule ${linkPath}: ${preStaged.paths.join(', ')}` };
  }
  let head = await git(['rev-parse', 'HEAD'], dir, { timeout: 5000 });
  if (!head.ok) return { ok: false, reason: `cannot read the HEAD of submodule ${linkPath}` };
  let staged = await scratchTreeOf(dir, paths);
  if (!staged.ok) return { ok: false, reason: `submodule ${linkPath}: ${staged.reason}` };
  return {
    ok: true,
    submodule: { path: linkPath, baseSha: head.stdout.trim(), stagedTree: staged.tree, paths },
    pinMove: move.pinMove,
  };
}

/**
 * Review step for submodules listed in the manifest. A submodule with no changed content only moves its pin.
 * @param {string} worktreePath
 * @param {string[]} paths the parent manifest
 * @param {Record<string, string[]>} named submodule files the manifest names, relative to each submodule
 * @param {string} repoRoot the base checkout, whose commit records where each submodule is published
 * @returns {Promise<{ ok: boolean, reason?: string, links?: string[], submodules?: { path: string, baseSha: string, stagedTree: string, paths: string[] }[], pinMoves?: { path: string, from: string|null, to: string, paths: string[], rewind?: boolean, dropped?: string[] }[], warnings?: string[] }>}
 */
export async function reviewSubmodules(worktreePath, paths, named, repoRoot) {
  let links = await gitlinksOf(worktreePath, paths);
  if (!links.ok) return { ok: false, reason: links.reason };
  let submodules = [];
  let pinMoves = [];
  for (let linkPath of links.paths) {
    let review = await reviewSubmodule(worktreePath, linkPath, named[linkPath] ?? [], repoRoot);
    if (!review.ok) return { ok: false, reason: review.reason };
    if (review.submodule) submodules.push(review.submodule);
    if (review.pinMove) pinMoves.push(review.pinMove);
  }
  let warnings = pinMoves.filter(move => move.rewind).map(({ path: linkPath, from, to, dropped }) => (
    `the pin of submodule ${linkPath} is a rewind: moving it from ${from} to ${to} drops ${dropped.length} commit${dropped.length === 1 ? '' : 's'} of the current pin: ${dropped.slice(0, 5).join('; ')}${dropped.length > 5 ? '; ...' : ''}`
  ));
  return { ok: true, links: links.paths, submodules, pinMoves, warnings };
}

/**
 * Why a submodule commit is not the reviewed one: it must follow the reviewed base, hold the reviewed tree and carry
 * the reviewed message. Null when it matches.
 * @param {string} dir
 * @param {string} sha
 * @param {{ path: string, baseSha: string, stagedTree: string }} sub
 * @param {string} message
 * @returns {Promise<string|null>}
 */
async function commitRefusal(dir, sha, sub, message) {
  let head = await git(['log', '-1', '--format=%P%x00%T%x00%B', sha], dir, { timeout: 5000 });
  if (!head.ok) return `cannot read commit ${sha} of submodule ${sub.path}`;
  let [parents, tree, body] = head.stdout.split('\0');
  if (parents.trim() !== sub.baseSha) return `commit ${sha} of submodule ${sub.path} does not follow the reviewed base ${sub.baseSha}`;
  if (tree.trim() !== sub.stagedTree) return `commit ${sha} of submodule ${sub.path} does not hold the reviewed content`;
  if (String(body ?? '').trim() !== message.trim()) return `commit ${sha} of submodule ${sub.path} does not carry the reviewed message`;
  return null;
}

async function branchRefusal(dir, branch, target, sub) {
  let current = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], dir, { timeout: 5000 });
  if (!current.ok) return null;
  let previous = current.stdout.trim();
  if (previous === target) return null;
  let ancestor = await git(['merge-base', '--is-ancestor', previous, target], dir, { timeout: 5000 });
  return ancestor.ok ? null : `branch ${branch} in submodule ${sub.path} holds ${previous}, which is not an ancestor of ${target}; it was not moved`;
}

async function planSubmoduleCommit(worktreePath, sub, message, branch) {
  let dir = path.join(worktreePath, sub.path);
  if (!hasCheckout(dir)) {
    return { ok: false, revalidate: true, reason: `submodule ${sub.path} is not checked out; review its content again` };
  }
  let head = await git(['rev-parse', 'HEAD'], dir, { timeout: 5000 });
  if (!head.ok) return { ok: false, reason: `cannot read the HEAD of submodule ${sub.path}` };
  let sha = head.stdout.trim();
  if (sha !== sub.baseSha) {
    let refusal = await commitRefusal(dir, sha, sub, message);
    if (refusal) return { ok: false, revalidate: true, reason: `submodule ${sub.path} moved after the approval: ${refusal}` };
    let changed = await changedPaths(dir);
    if (!changed.ok || changed.entries.length) {
      return { ok: false, revalidate: true, reason: `submodule ${sub.path} has uncommitted changes after its reviewed commit ${sha}` };
    }
    let branchProblem = await branchRefusal(dir, branch, sha, sub);
    if (branchProblem) return { ok: false, revalidate: true, reason: branchProblem };
    return { ok: true, landed: true, sha };
  }
  let changed = await changedPaths(dir);
  if (!changed.ok) return { ok: false, reason: `git status failed in submodule ${sub.path}: ${changed.detail}` };
  if (!sameFileSet(changed.entries.map(entry => entry.path), sub.paths)) {
    return { ok: false, revalidate: true, reason: `submodule ${sub.path} changed after the approval; review it again` };
  }
  let staged = await scratchTreeOf(dir, sub.paths);
  if (!staged.ok) return { ok: false, reason: `submodule ${sub.path}: ${staged.reason}` };
  if (staged.tree !== sub.stagedTree) {
    return { ok: false, revalidate: true, reason: `the content of submodule ${sub.path} changed after the approval; review it again` };
  }
  let branchProblem = await branchRefusal(dir, branch, sub.baseSha, sub);
  if (branchProblem) return { ok: false, revalidate: true, reason: branchProblem };
  return { ok: true, landed: false };
}

async function keepOnBranch(dir, branch, sha) {
  let ref = `refs/heads/${branch}`;
  let current = await git(['rev-parse', '--verify', '--quiet', ref], dir, { timeout: 5000 });
  let zero = '0'.repeat(sha.length);
  if (!current.ok) {
    let created = await git(['update-ref', ref, sha, zero], dir, { timeout: 5000 });
    return created.ok ? { ok: true } : { ok: false, reason: `cannot create branch ${branch}: ${(created.stderr || '').trim()}` };
  }
  let previous = current.stdout.trim();
  if (previous === sha) return { ok: true };
  let ancestor = await git(['merge-base', '--is-ancestor', previous, sha], dir, { timeout: 5000 });
  if (!ancestor.ok) return { ok: false, reason: `branch ${branch} is not an ancestor of the new commit; it was not moved` };
  let moved = await git(['update-ref', ref, sha, previous], dir, { timeout: 5000 });
  return moved.ok ? { ok: true } : { ok: false, reason: `cannot move branch ${branch}: ${(moved.stderr || '').trim()}` };
}

async function commitSubmodule(worktreePath, sub, message, branch) {
  let dir = path.join(worktreePath, sub.path);
  let outcome = await withIndexRollback(dir, async () => {
    let staged = await stageManifest(dir, sub.paths);
    if (!staged.ok) return { ok: false, committed: false, reason: `submodule ${sub.path}: ${staged.reason}` };
    let commit = await git(['commit', '-m', message], dir);
    if (!commit.ok) {
      return { ok: false, committed: false, reason: `submodule ${sub.path}: git commit failed: ${(commit.stderr || commit.stdout || '').trim()}` };
    }
    return { ok: true, committed: true };
  });
  if (!outcome.committed) return { ok: false, reason: outcome.reason };
  let head = await git(['rev-parse', 'HEAD'], dir, { timeout: 5000 });
  let sha = head.stdout.trim();
  let altered = await commitRefusal(dir, sha, sub, message);
  if (altered) return { ok: false, revalidate: true, reason: `${altered}; a commit hook changed the reviewed content, nothing else was committed` };
  let kept = await keepOnBranch(dir, branch, sha);
  if (!kept.ok) return { ok: false, reason: `submodule ${sub.path} committed ${sha}, but ${kept.reason}` };
  return { ok: true, commit: { path: sub.path, sha, branch } };
}

/**
 * Recovery check of a parent pin: the submodule commit the parent records must be the reviewed commit, and the card
 * branch in that submodule must hold it.
 * @param {string} worktreePath the card worktree
 * @param {{ path: string, baseSha: string, stagedTree: string }} sub
 * @param {string} message the reviewed commit message
 * @param {string} branch the card branch
 * @returns {Promise<string|null>} why the pin cannot be recovered, or null
 */
export async function pinnedCommitRefusal(worktreePath, sub, message, branch) {
  let pin = await git(['rev-parse', `HEAD:${sub.path}`], worktreePath, { timeout: 5000 });
  if (!pin.ok) return `cannot read the pin of submodule ${sub.path}`;
  let sha = pin.stdout.trim();
  let dir = path.join(worktreePath, sub.path);
  if (!hasCheckout(dir)) return `submodule ${sub.path} is not checked out; its pinned commit ${sha} cannot be verified`;
  let refusal = await commitRefusal(dir, sha, sub, message);
  if (refusal) return refusal;
  let ref = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], dir, { timeout: 5000 });
  if (!ref.ok || ref.stdout.trim() !== sha) return `branch ${branch} in submodule ${sub.path} does not hold the pinned commit ${sha}`;
  return null;
}

/**
 * Commit step for submodules: validates every submodule before the first commit, then commits each one that has
 * not landed. A submodule whose commit already landed for this approval (a retry after a parent failure) is
 * verified against the reviewed commit and only has its card branch updated; it is never committed again.
 * @param {{ worktreePath: string, submodules: { path: string, baseSha: string, stagedTree: string, paths: string[] }[], message: string, branch: string }} input
 * @returns {Promise<{ ok: boolean, revalidate?: boolean, reason?: string, commits: { path: string, sha: string, branch: string }[] }>}
 */
export async function commitSubmodules({ worktreePath, submodules, message, branch }) {
  let plans = [];
  for (let sub of submodules) {
    let plan = await planSubmoduleCommit(worktreePath, sub, message, branch);
    if (!plan.ok) return { ok: false, revalidate: plan.revalidate, reason: plan.reason, commits: [] };
    plans.push({ sub, plan });
  }
  let commits = [];
  for (let { sub, plan } of plans) {
    if (plan.landed) {
      let dir = path.join(worktreePath, sub.path);
      let kept = await keepOnBranch(dir, branch, plan.sha);
      if (!kept.ok) return { ok: false, reason: `submodule ${sub.path}: ${kept.reason}`, commits };
      commits.push({ path: sub.path, sha: plan.sha, branch });
      continue;
    }
    let result = await commitSubmodule(worktreePath, sub, message, branch);
    if (!result.ok) {
      return { ok: false, revalidate: result.revalidate, reason: `${result.reason}; commits already made: ${commits.map(c => c.path).join(', ') || 'none'}`, commits };
    }
    commits.push(result.commit);
  }
  return { ok: true, commits };
}

/**
 * The parent tree after the submodule commits differs from the approved tree only by the submodule pins.
 * @param {string} worktreePath
 * @param {string} approvedTree
 * @param {string} tree
 * @param {string[]} pinPaths
 * @returns {Promise<boolean>}
 */
export async function treeDiffersOnlyAtPins(worktreePath, approvedTree, tree, pinPaths) {
  if (approvedTree === tree) return true;
  let diff = await git(['diff-tree', '-r', '--name-only', '-z', approvedTree, tree], worktreePath, { timeout: 10_000 });
  if (!diff.ok) return false;
  let names = diff.stdout.split('\0').filter(Boolean);
  return names.length > 0 && names.every(name => pinPaths.includes(name));
}
