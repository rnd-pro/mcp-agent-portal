import { copyFile, mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { git, plainGit, plainGitOver } from './git-command.js';
import { committedBytesRefusal } from './workflow-commit-bytes.js';

// Git change reading and staging shared by the /commit gate and its submodule step. A review stages the manifest on a
// scratch copy of the checkout's index, so it never changes what the user staged. Only the commit step stages on the
// real index, and when no commit lands it restores the index it saved.

function changeKind(code) {
  if (code.includes('?') || code.includes('A')) return 'added';
  if (code.includes('D')) return 'removed';
  return 'modified';
}

// core.worktree can make Git read the files of another folder than the one the audit read.
async function otherWorktree(checkoutPath) {
  let top = await plainGit(['rev-parse', '--show-toplevel'], checkoutPath, { timeout: 5000 });
  let actual = top.stdout.replace(/\n$/, '');
  if (top.ok && existsSync(actual) && realpathSync(actual) === realpathSync(checkoutPath)) return null;
  return `Git does not read the files of ${checkoutPath} but of ${actual || 'no folder'}; `
    + 'core.worktree in the Git config of that checkout has to name the checkout itself';
}

/**
 * The changed paths of a worktree (untracked files listed one by one, a rename lists both paths).
 * @param {string} worktreePath
 * @param {{ timeout?: number, isReadOnly?: boolean }} [options] `isReadOnly`: Git does not store what it learned in the index either
 * @returns {Promise<{ ok: boolean, entries: { path: string, kind: string }[], detail?: string }>}
 */
export async function changedPaths(worktreePath, { timeout = 10_000, isReadOnly = false } = {}) {
  let other = await otherWorktree(worktreePath);
  if (other) return { ok: false, entries: [], detail: other };
  let status = await plainGit([
    ...(isReadOnly ? ['--no-optional-locks'] : []), 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none',
  ], worktreePath, { timeout });
  if (!status.ok) return { ok: false, entries: [], detail: (status.stderr || '').trim() };
  let records = status.stdout.split('\0');
  let entries = new Map();
  for (let index = 0; index < records.length; index += 1) {
    let record = records[index];
    if (record.length < 4) continue;
    entries.set(record.slice(3), { path: record.slice(3), kind: changeKind(record.slice(0, 2)) });
    if ('RC'.includes(record[0])) {
      index += 1;
      if (records[index]) entries.set(records[index], { path: records[index], kind: 'modified' });
    }
  }
  return { ok: true, entries: [...entries.values()] };
}

/**
 * Splits the changed paths by the reviewed manifest. A listed path that has no change is `missing`.
 * @param {{ path: string, kind: string }[]} entries
 * @param {string[]} manifest
 * @returns {{ manifest: { path: string, kind: string }[], leftOutside: string[], missing: string[] }}
 */
export function splitChangedPaths(entries, manifest) {
  let listed = new Set(manifest);
  let changed = new Set(entries.map(entry => entry.path));
  return {
    manifest: entries.filter(entry => listed.has(entry.path)),
    leftOutside: entries.filter(entry => !listed.has(entry.path)).map(entry => entry.path),
    missing: manifest.filter(file => !changed.has(file)),
  };
}

/**
 * @param {string} worktreePath
 * @param {Record<string, string>} [env] index selection, for example GIT_INDEX_FILE of a scratch copy
 * @returns {Promise<{ ok: boolean, paths?: string[], detail?: string }>} the paths in the index that differ from HEAD
 */
export async function stagedPaths(worktreePath, env = null) {
  let res = await plainGit(['diff', '--cached', '--no-renames', '--name-only', '-z', '--ignore-submodules=none'], worktreePath, { timeout: 10_000, env });
  if (!res.ok) return { ok: false, detail: (res.stderr || '').trim() };
  return { ok: true, paths: res.stdout.split('\0').filter(Boolean) };
}

async function indexFileOf(checkoutPath) {
  let located = await plainGit(['rev-parse', '--path-format=absolute', '--git-path', 'index'], checkoutPath, { timeout: 5000 });
  if (!located.ok) return { ok: false, reason: `cannot locate the git index: ${(located.stderr || '').trim()}` };
  return { ok: true, file: located.stdout.trim() };
}

async function withTempDir(body) {
  let dir = await mkdtemp(path.join(tmpdir(), 'card-commit-index-'));
  try {
    return await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Git reads a file again when its time is not older than the index. A copy with a new time would hide an edit of the same
// size made within the same second as the index. An earlier time only makes Git read more files, so it is rounded down.
async function copyWithTime(source, target) {
  let { mtimeNs } = await stat(source, { bigint: true });
  await copyFile(source, target);
  let time = Number(mtimeNs / 1_000_000_000n);
  await utimes(target, time, time);
}

async function copyIndex(source, target) {
  try {
    await copyWithTime(source, target);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `cannot copy the git index (${error.code ?? error.message}); the index is not used` };
  }
}

/**
 * Runs the callback with GIT_INDEX_FILE pointing at a copy of the checkout's index. The real index is never used.
 * @template T
 * @param {string} checkoutPath
 * @param {(env: Record<string, string>) => Promise<T>} run
 * @param {{ fromHead?: boolean }} [options] `fromHead` fills the scratch index from the commit instead, so that nothing staged
 *   in the checkout counts
 * @returns {Promise<{ ok: boolean, value?: T, reason?: string }>}
 */
export async function withScratchIndex(checkoutPath, run, { fromHead = false } = {}) {
  let located = await indexFileOf(checkoutPath);
  if (!located.ok) return located;
  return withTempDir(async dir => {
    let scratch = path.join(dir, 'index');
    let env = { GIT_INDEX_FILE: scratch };
    if (fromHead) {
      let read = await plainGit(['read-tree', 'HEAD'], checkoutPath, { timeout: 30_000, env });
      if (!read.ok) return { ok: false, reason: `the commit of the checkout cannot be read: ${read.stderr.trim()}` };
      // The hooks of a commit compare files with this index by their times first.
      await plainGit(['update-index', '-q', '--refresh'], checkoutPath, { timeout: 60_000, env });
      return { ok: true, value: await run(env) };
    }
    let copied = await copyIndex(located.file, scratch);
    if (!copied.ok) return { ok: false, reason: copied.reason };
    return { ok: true, value: await run(env) };
  });
}

/**
 * Runs the body on the real index and restores the index saved before it unless the body reports a landed commit.
 * A restore that cannot be written throws, so a broken index is never reported as clean.
 * @param {string} checkoutPath
 * @param {() => Promise<{ ok: boolean, committed: boolean, reason?: string }>} body
 * @returns {Promise<{ ok: boolean, committed: boolean, reason?: string }>}
 */
export async function withIndexRollback(checkoutPath, body) {
  let located = await indexFileOf(checkoutPath);
  if (!located.ok) return { ok: false, committed: false, reason: located.reason };
  return withTempDir(async dir => {
    let saved = path.join(dir, 'index');
    let copied = await copyIndex(located.file, saved);
    if (!copied.ok) return { ok: false, committed: false, reason: copied.reason };
    let outcome = { ok: false, committed: false };
    try {
      outcome = await body();
    } finally {
      if (!outcome.committed) await copyWithTime(saved, located.file);
    }
    return outcome;
  });
}

function onDisk(worktreePath, file) {
  try {
    lstatSync(path.join(worktreePath, file));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

async function indexedPaths(worktreePath, paths, env) {
  if (!paths.length) return { ok: true, paths: new Set() };
  let res = await plainGitOver(['ls-files', '-z'], paths, worktreePath, { timeout: 10_000, env });
  if (!res.ok) return { ok: false, reason: `git ls-files failed: ${(res.stderr || '').trim()}` };
  return { ok: true, paths: new Set(res.stdout.split('\0').filter(Boolean)) };
}

/**
 * Stages the manifest and writes its tree. A path absent from both the index and the disk was removed with git rm and
 * is already staged, so it is not added again. The tree is refused when it does not hold the bytes on disk.
 * @param {string} worktreePath
 * @param {string[]} paths
 * @param {Record<string, string>} [env] index selection, for example GIT_INDEX_FILE of a scratch copy
 * @returns {Promise<{ ok: boolean, tree?: string, revalidate?: boolean, reason?: string }>} the tree the paths make, staged on the index
 */
export async function stageManifest(worktreePath, paths, env = null) {
  let indexed = await indexedPaths(worktreePath, paths, env);
  if (!indexed.ok) return { ok: false, reason: indexed.reason };
  let addable = paths.filter(file => indexed.paths.has(file) || onDisk(worktreePath, file));
  if (addable.length) {
    let add = await plainGit(['add', '--pathspec-from-file=-', '--pathspec-file-nul'], worktreePath, { timeout: 120_000, env, input: addable.join('\0') });
    if (!add.ok) return { ok: false, reason: `git add failed: ${(add.stderr || '').trim()}` };
  }
  let tree = await plainGit(['write-tree'], worktreePath, { timeout: 10_000, env });
  if (!tree.ok) return { ok: false, reason: `git write-tree failed: ${(tree.stderr || '').trim()}` };
  let sha = tree.stdout.trim();
  let refusal = await committedBytesRefusal(worktreePath, { base: 'HEAD', tree: sha, paths });
  return refusal ? { ok: false, revalidate: true, reason: refusal } : { ok: true, tree: sha };
}

async function headState(dir) {
  let branch = await plainGit(['symbolic-ref', '--quiet', 'HEAD'], dir, { timeout: 5000 });
  let head = await plainGit(['log', '-1', '--format=%H%x00%P%x00%T%x00%B', 'HEAD'], dir, { timeout: 5000 });
  let [sha, parents, tree, body] = head.stdout.split('\0');
  return { ok: head.ok, branch: branch.stdout.trim(), sha, parents, tree, body: String(body ?? '').trim() };
}

async function keepRefused(dir, branch, sha) {
  let kept = `${branch}-refused-${sha.slice(0, 12)}`;
  let created = await git(['update-ref', `refs/heads/${kept}`, sha], dir, { timeout: 5000 });
  return created.ok ? { ok: true, kept } : { ok: false, detail: (created.stderr || '').trim() };
}

// Moves the branch back to the reviewed base. The reviewed content stays on a branch as a commit of its own, because a hook
// can leave the commit it was part of on no branch; so does what the hook made. No file on disk is touched.
async function takeBack(dir, { before, after, branch, tree, message }) {
  let made = await git(['commit-tree', tree, '-p', before.sha, '-m', message], dir, { timeout: 5000 });
  let reviewed = made.ok ? await keepRefused(dir, branch, made.stdout.trim()) : { ok: false, detail: (made.stderr || '').trim() };
  let content = reviewed.ok ? `the reviewed content is kept on branch ${reviewed.kept}` : `the reviewed content could not be kept on a branch: ${reviewed.detail}`;
  if (after.branch !== before.branch) return { ok: false, detail: `it was not taken back, because the checked-out branch changed; ${content}` };
  let refused = after.sha === before.sha ? { ok: true, kept: null } : await keepRefused(dir, branch, after.sha);
  if (!reviewed.ok || !refused.ok) return { ok: false, detail: `it was not taken back; ${content}` };
  let moved = await git(['update-ref', 'HEAD', before.sha, after.sha], dir, { timeout: 5000 });
  if (!moved.ok) return { ok: false, detail: `it was not taken back: ${(moved.stderr || '').trim()}; ${content}` };
  return { ok: true, detail: `it was taken back; ${content}${refused.kept ? `, and the commit of the hook on ${refused.kept}` : ''}` };
}

/**
 * Commits the staged tree with the hooks of the repository and compares the finished commit with it. The staged tree holds
 * the audited bytes, so a commit with that tree does too; any other commit is taken back.
 * @param {string} dir
 * @param {{ message: string, tree: string, branch: string, expectedParent?: string, exactMessage?: boolean, env?: Record<string, string>|null }} input
 *   `branch` starts the names of the branches that keep refused commits; `env` selects the index that holds the tree
 * @returns {Promise<{ ok: boolean, committed: boolean, sha?: string, revalidate?: boolean, reason?: string }>} `committed`
 *   tells whether the checkout is on a new commit
 */
export async function commitStaged(dir, { message, tree, branch, expectedParent, exactMessage = false, env = null }) {
  let before = await headState(dir);
  if (!before.ok) return { ok: false, committed: false, reason: 'cannot read the HEAD of the checkout' };
  if (expectedParent && (before.sha !== expectedParent || before.branch !== `refs/heads/${branch}`)) {
    return { ok: false, committed: false, reason: 'the reviewed branch or parent changed' };
  }
  let commit = await git(['commit', '-m', message], dir, { env });
  let after = await headState(dir);
  if (!commit.ok && after.sha === before.sha) {
    return { ok: false, committed: false, reason: `git commit failed: ${(commit.stderr || commit.stdout || '').trim()}` };
  }
  if (!after.ok) return { ok: false, committed: true, revalidate: true, reason: 'cannot read the finished commit' };
  let problem = null;
  if (after.branch !== before.branch) problem = 'is on another branch';
  else if (after.parents !== before.sha) problem = 'does not follow the reviewed base';
  else if (after.tree !== tree) problem = 'does not hold the reviewed content';
  else if (exactMessage && after.body !== message.trim()) problem = 'does not carry the reviewed message';
  if (!problem) return { ok: true, committed: true, sha: after.sha };
  // In the owner’s checkout a concurrent commit may be someone else's. Never rewind it.
  if (expectedParent) {
    return { ok: false, committed: true, revalidate: true, reason: `HEAD ${after.sha} ${problem}; inspect the branch before retrying` };
  }
  let undone = await takeBack(dir, { before, after, branch, tree, message });
  return {
    ok: false,
    committed: !undone.ok,
    revalidate: true,
    reason: `HEAD ${after.sha} ${problem} after git commit; a commit hook changed the reviewed content or the branch, so the commit is refused: ${undone.detail}. `
      + 'Ask the owner of the project to decide about the hook',
  };
}

/**
 * The tree the manifest makes, computed on a scratch index so the real index is untouched.
 * @param {string} worktreePath
 * @param {string[]} paths
 * @returns {Promise<{ ok: boolean, tree?: string, reason?: string }>}
 */
export async function scratchTreeOf(worktreePath, paths) {
  let scratch = await withScratchIndex(worktreePath, env => stageManifest(worktreePath, paths, env));
  return scratch.ok ? scratch.value : { ok: false, reason: scratch.reason };
}

/**
 * @param {string[]} left
 * @param {string[]} right
 * @returns {boolean} true when both lists hold the same paths
 */
export function sameFileSet(left, right) {
  let sortedLeft = [...left].sort();
  let sortedRight = [...right].sort();
  return sortedLeft.length === sortedRight.length && sortedLeft.every((file, index) => file === sortedRight[index]);
}
