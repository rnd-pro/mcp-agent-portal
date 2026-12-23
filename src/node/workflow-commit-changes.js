import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { plainGit } from './git-command.js';

// Git change reading and staging shared by the /commit gate and its submodule step. A review stages the manifest on a
// scratch copy of the checkout's index, so it never changes what the user staged. Only the commit step stages on the
// real index, and when no commit lands it restores the index it saved.

function changeKind(code) {
  if (code.includes('?') || code.includes('A')) return 'added';
  if (code.includes('D')) return 'removed';
  return 'modified';
}

/**
 * The changed paths of a worktree (untracked files listed one by one, a rename lists both paths).
 * @param {string} worktreePath
 * @returns {Promise<{ ok: boolean, entries: { path: string, kind: string }[], detail?: string }>}
 */
export async function changedPaths(worktreePath) {
  let status = await plainGit(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], worktreePath, { timeout: 10_000 });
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

async function copyIndex(source, target) {
  try {
    await copyFile(source, target);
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
 * @returns {Promise<{ ok: boolean, value?: T, reason?: string }>}
 */
export async function withScratchIndex(checkoutPath, run) {
  let located = await indexFileOf(checkoutPath);
  if (!located.ok) return located;
  return withTempDir(async dir => {
    let scratch = path.join(dir, 'index');
    let copied = await copyIndex(located.file, scratch);
    if (!copied.ok) return { ok: false, reason: copied.reason };
    return { ok: true, value: await run({ GIT_INDEX_FILE: scratch }) };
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
      if (!outcome.committed) await copyFile(saved, located.file);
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
  let res = await plainGit(['ls-files', '-z', '--', ...paths], worktreePath, { timeout: 10_000, env });
  if (!res.ok) return { ok: false, reason: `git ls-files failed: ${(res.stderr || '').trim()}` };
  return { ok: true, paths: new Set(res.stdout.split('\0').filter(Boolean)) };
}

/**
 * Stages the manifest and writes its tree. A path absent from both the index and the disk was removed with git rm and
 * is already staged, so it is not added again.
 * @param {string} worktreePath
 * @param {string[]} paths
 * @param {Record<string, string>} [env] index selection, for example GIT_INDEX_FILE of a scratch copy
 * @returns {Promise<{ ok: boolean, tree?: string, reason?: string }>} the tree the paths make, staged on the index
 */
export async function stageManifest(worktreePath, paths, env = null) {
  let indexed = await indexedPaths(worktreePath, paths, env);
  if (!indexed.ok) return { ok: false, reason: indexed.reason };
  let addable = paths.filter(file => indexed.paths.has(file) || onDisk(worktreePath, file));
  if (addable.length) {
    let add = await plainGit(['add', '--', ...addable], worktreePath, { timeout: 120_000, env });
    if (!add.ok) return { ok: false, reason: `git add failed: ${(add.stderr || '').trim()}` };
  }
  let tree = await plainGit(['write-tree'], worktreePath, { timeout: 10_000, env });
  if (!tree.ok) return { ok: false, reason: `git write-tree failed: ${(tree.stderr || '').trim()}` };
  return { ok: true, tree: tree.stdout.trim() };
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
