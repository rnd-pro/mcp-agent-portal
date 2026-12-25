// What the files of a shared copy hold, compared by Git object names, and the changes the Portal itself makes to them:
// saving the present state, parking the files of a card and bringing them back.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { commonGitDir, sanitizeToken } from '../card-worktree-location.js';
import { plainGit } from '../git-command.js';
import { withFileLock } from '../ops/file-lock.js';
import { changedPaths, stageManifest, withScratchIndex } from '../workflow-commit-changes.js';
import { isCommitForbiddenPath } from '../workflow-commit-policy.js';

export const CARD_FOLDERS = 'tmp/cards';
export const ABSENT = 'absent';
const UNREADABLE = 'unreadable';

const COPY_LOCK = 'agent-portal-shared-copy.lock';
const LOCK_WAIT_MS = 300_000;
const STALE_MS = 30 * 60_000;
const SAVED_REFS = 'refs/agent-portal/shared-copy';
const SAVED_STATES = 200;
const HASHED_AT_ONCE = 200;
const LITERAL = { GIT_LITERAL_PATHSPECS: '1' };

/**
 * The folder of a card in the shared copy, for its temporary and output files.
 * @param {string} cardId
 * @returns {string} relative to the copy
 */
export function cardFolder(cardId) {
  return `${CARD_FOLDERS}/${sanitizeToken(cardId)}`;
}

/**
 * One Portal operation at a time that moves the branch of the copy or rewrites its files. Not reentrant.
 * @template T
 * @param {string} copyPath
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
export async function withCopyLock(copyPath, work) {
  let common = await commonGitDir(copyPath);
  if (!common) throw new Error(`${copyPath} is not a Git checkout`);
  return withFileLock(path.join(common, COPY_LOCK), work, { timeoutMs: LOCK_WAIT_MS, staleMs: STALE_MS });
}

/**
 * @param {string} dir
 * @param {string} [ref]
 * @returns {Promise<string>}
 */
export async function commitAt(dir, ref = 'HEAD') {
  let commit = await plainGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir);
  if (!commit.ok) throw new Error(`${ref} of ${dir} cannot be read`);
  return commit.stdout.trim();
}

/**
 * What a commit or tree holds at the given paths.
 * @param {string} dir
 * @param {string} ref
 * @param {string[]} paths
 * @returns {Promise<Map<string, string>>} `<mode> <object>` or `absent`, by path
 */
export async function heldAt(dir, ref, paths) {
  let held = new Map(paths.map(file => [file, ABSENT]));
  if (!paths.length) return held;
  let list = await plainGit(['ls-tree', '-z', '--full-tree', ref, '--', ...paths], dir, { env: LITERAL });
  if (!list.ok) throw new Error(`the files of ${ref} cannot be read: ${list.stderr.trim()}`);
  for (let line of list.stdout.split('\0').filter(Boolean)) {
    let [entry, file] = [line.slice(0, line.indexOf('\t')), line.slice(line.indexOf('\t') + 1)];
    let [mode, , object] = entry.split(' ');
    if (held.has(file)) held.set(file, `${mode} ${object}`);
  }
  return held;
}

async function contentAt(location, algorithm) {
  let stat = await fs.lstat(location);
  if (!stat.isFile() && !stat.isSymbolicLink()) return 'folder';
  let bytes = stat.isSymbolicLink() ? Buffer.from(await fs.readlink(location)) : await fs.readFile(location);
  let object = crypto.createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  let mode = stat.isSymbolicLink() ? '120000' : stat.mode & 0o100 ? '100755' : '100644';
  return `${mode} ${object}`;
}

// One file nobody can read must not keep all cards from working.
async function onDisk(dir, file, algorithm) {
  return contentAt(path.join(dir, file), algorithm).catch(error => {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return ABSENT;
    if (['EACCES', 'EPERM'].includes(error.code)) return UNREADABLE;
    throw error;
  });
}

/**
 * What the checkout holds at the given paths, written like heldAt.
 * @param {string} dir
 * @param {string[]} paths
 * @returns {Promise<Map<string, string>>}
 */
export async function heldNow(dir, paths) {
  let algorithm = (await commitAt(dir)).length === 64 ? 'sha256' : 'sha1';
  let held = new Map();
  for (let file of paths) held.set(file, await onDisk(dir, file, algorithm));
  return held;
}

// The same with the object Git would store: line endings and filters count as in the commit, so the commit of the files
// does not change their revision.
async function storedNow(dir, paths) {
  let held = await heldNow(dir, paths);
  let files = paths.filter(file => held.get(file).startsWith('100'));
  for (let start = 0; start < files.length; start += HASHED_AT_ONCE) {
    let part = files.slice(start, start + HASHED_AT_ONCE);
    let hashed = await plainGit(['hash-object', '--', ...part], dir, { timeout: 60_000 });
    if (!hashed.ok) throw new Error(`the held files cannot be read: ${hashed.stderr.trim()}`);
    let objects = hashed.stdout.trim().split('\n');
    part.forEach((file, index) => held.set(file, `${held.get(file).split(' ')[0]} ${objects[index]}`));
  }
  return held;
}

/**
 * The paths of the checkout that differ from its commit.
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
export async function changedIn(dir) {
  let changed = await changedPaths(dir);
  if (!changed.ok) throw new Error(`the changes of ${dir} cannot be read: ${changed.detail}`);
  return changed.entries.map(entry => entry.path);
}

/**
 * @param {string} dir
 * @returns {Promise<Record<string, string>>} the changed paths with what they hold
 */
export async function changedState(dir) {
  return Object.fromEntries(await heldNow(dir, await changedIn(dir)));
}

/**
 * The revision of the files of one card: what each held before and holds now. Another card's work does not move it, and
 * the commit of exactly these files does not either.
 * @param {string} dir
 * @param {string[]} paths
 * @param {{ commit?: string|null, onlyChanged?: boolean }} [options] `commit`: the commit that holds the files of the card;
 *   `onlyChanged` leaves out held files without a change
 * @returns {Promise<{ key: string, paths: string[] }>}
 */
export async function filesRevision(dir, paths, { commit = null, onlyChanged = true } = {}) {
  let files = [...paths].sort();
  if (!commit && onlyChanged) {
    let changed = new Set(await changedIn(dir));
    files = files.filter(file => changed.has(file));
  }
  let before = await heldAt(dir, commit ? `${commit}^` : 'HEAD', files);
  let after = commit ? await heldAt(dir, commit, files) : await storedNow(dir, files);
  let lines = files.map(file => `${file}\0${before.get(file)}\0${after.get(file)}`);
  return {
    key: crypto.createHash('sha256').update(lines.join('\0\0')).digest('hex').slice(0, 12),
    paths: files,
  };
}

/**
 * A tree of the present commit in which only the given paths have what the checkout holds.
 * @param {string} dir
 * @param {string[]} paths
 * @param {Record<string, string>} env the scratch index, filled from HEAD
 * @returns {Promise<{ ok: true, tree: string } | { ok: false, revalidate?: boolean, reason: string }>}
 */
export async function stageOnly(dir, paths, env) {
  let staged = await stageManifest(dir, paths, { ...env, ...LITERAL });
  if (!staged.ok || !staged.tree) return { ok: false, revalidate: staged.revalidate, reason: staged.reason ?? 'the files cannot be staged' };
  let differs = await plainGit(['diff-tree', '-r', '-z', '--name-only', '--no-renames', 'HEAD', staged.tree], dir);
  if (!differs.ok) return { ok: false, reason: `the staged files cannot be listed: ${differs.stderr.trim()}` };
  let given = new Set(paths);
  let others = differs.stdout.split('\0').filter(file => file && !given.has(file));
  if (others.length) return { ok: false, reason: `files outside the list would be staged: ${others.join(', ')}` };
  return { ok: true, tree: staged.tree };
}

async function commitTree(dir, tree, message) {
  let commit = await plainGit(['commit-tree', tree, '-p', 'HEAD', '-m', message], dir);
  if (!commit.ok) throw new Error(`the files cannot be saved: ${commit.stderr.trim()}`);
  return commit.stdout.trim();
}

// Puts what the checkout holds now into the index, also that a path is gone. Git takes all paths or none, so a refusal is
// narrowed down to the paths that cause it.
async function indexPresent(dir, paths, env) {
  if (!paths.length) return [];
  let taken = await plainGit(['update-index', '--add', '--remove', '--replace', '--', ...paths], dir, { timeout: 120_000, env });
  if (taken.ok) return [];
  if (paths.length > 1) {
    let half = Math.ceil(paths.length / 2);
    return [...await indexPresent(dir, paths.slice(0, half), env), ...await indexPresent(dir, paths.slice(half), env)];
  }
  // It can have gone away in this moment.
  return fs.lstat(path.join(dir, paths[0])).then(() => paths, () => []);
}

/**
 * Saves the present changes of all cards under a private ref, without a change on disk or in the index. Files a commit
 * never carries are left out.
 * @param {string} dir
 * @param {number} at
 * @returns {Promise<{ commit: string|null, unsaved: string[] }>} no commit without changes; `unsaved`: paths Git cannot take,
 *   for example a file without the right to read it or a folder that is a repository
 */
export async function saveState(dir, at) {
  let changed = (await changedIn(dir)).filter(file => !isCommitForbiddenPath(file));
  let unsaved = changed.filter(file => file.endsWith('/'));
  let paths = changed.filter(file => !file.endsWith('/'));
  if (!paths.length) return { commit: null, unsaved };
  let scratch = await withScratchIndex(dir, async env => {
    // Unlike a commit, the copy may change meanwhile: what is read here is the state that is kept.
    unsaved.push(...await indexPresent(dir, paths, env));
    let tree = await plainGit(['write-tree'], dir, { env });
    if (!tree.ok) throw new Error(`the changes in ${dir} cannot be saved: ${tree.stderr.trim()}`);
    return tree.stdout.trim();
  }, { fromHead: true });
  if (!scratch.ok) throw new Error(scratch.reason);
  let commit = await commitTree(dir, scratch.value, 'Saved state of the shared copy');
  let kept = await plainGit(['update-ref', `${SAVED_REFS}/${String(at).padStart(15, '0')}`, commit], dir);
  if (!kept.ok) throw new Error(`the saved state cannot be kept: ${kept.stderr.trim()}`);
  let refs = await plainGit(['for-each-ref', '--format=%(refname)', `${SAVED_REFS}/`], dir);
  for (let ref of refs.stdout.split('\n').filter(Boolean).sort().slice(0, -SAVED_STATES)) await plainGit(['update-ref', '-d', ref], dir);
  return { commit, unsaved };
}

/**
 * Sets the index entries of the paths back to the present commit. Git status would otherwise show a landed commit as a
 * staged reversal.
 * @param {string} dir
 * @param {string[]} paths
 * @returns {Promise<void>}
 */
export async function refreshIndex(dir, paths) {
  for (let attempt = 0; ; attempt += 1) {
    let reset = await plainGit(['reset', '--quiet', 'HEAD', '--', ...paths], dir, { timeout: 30_000, env: LITERAL });
    if (reset.ok) return;
    // Another Git command of a run can hold the index for a moment.
    if (attempt >= 20 || !/index\.lock/.test(reset.stderr)) throw new Error(`the index of ${dir} cannot be refreshed: ${reset.stderr.trim()}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/**
 * Saves the changed files of a card as a commit on a branch of their own and sets them back in the copy. Call it under the
 * lock, when no run of the card is alive. When the bytes cannot be saved exactly, nothing is changed.
 * @param {{ dir: string, paths: string[], branch: string, message: string, onSaved: (parked: { branch: string, commit: string, paths: string[] }) => void }} input
 *   `onSaved` records the branch before a file changes, so an interruption loses nothing
 * @returns {Promise<{ ok: true, parked: { branch: string, commit: string, paths: string[] }|null } | { ok: false, reason: string }>}
 */
export async function parkFiles({ dir, paths, branch, message, onSaved }) {
  let changed = new Set(await changedIn(dir));
  let files = paths.filter(file => changed.has(file));
  if (!files.length) return { ok: true, parked: null };
  let scratch = await withScratchIndex(dir, env => stageOnly(dir, files, env), { fromHead: true });
  let staged = scratch.ok ? scratch.value : { ok: false, reason: scratch.reason };
  if (!staged.ok) return { ok: false, reason: staged.reason };
  let commit = await commitTree(dir, staged.tree, message);
  let [saved, now, base] = [await heldAt(dir, commit, files), await heldNow(dir, files), await heldAt(dir, 'HEAD', files)];
  let moved = files.filter(file => saved.get(file) !== now.get(file));
  if (moved.length) return { ok: false, reason: `Git does not keep the exact bytes of ${moved.join(', ')}, or they changed while they were saved` };
  let created = await plainGit(['update-ref', `refs/heads/${branch}`, commit, ''], dir);
  if (!created.ok) return { ok: false, reason: `the branch ${branch} cannot be made: ${created.stderr.trim()}` };
  let parked = { branch, commit, paths: files };
  onSaved(parked);
  // A staged edit would stay in the index. It goes first: until the files are written the edit is still on disk.
  await refreshIndex(dir, files);
  await writeFiles(dir, 'HEAD', base);
  return { ok: true, parked };
}

/**
 * Files are written by Git, so modes and links are restored as well.
 * @param {string} dir
 * @param {string} source a commit
 * @param {Map<string, string>} held what the commit holds at the paths to write
 */
export async function writeFiles(dir, source, held) {
  let present = [...held].filter(([, value]) => value !== ABSENT).map(([file]) => file);
  if (present.length) {
    let restored = await plainGit(['restore', `--source=${source}`, '--worktree', '--', ...present], dir, { timeout: 120_000, env: LITERAL });
    if (!restored.ok) throw new Error(`the files cannot be written: ${restored.stderr.trim()}`);
  }
  for (let [file, value] of held) if (value === ABSENT) await fs.rm(path.join(dir, file), { force: true });
}

/**
 * Writes the parked files of a card back. A file that has another base now is left alone: its parked content has to be
 * merged by the card. Call it under the lock, when the card holds the paths and they have no change.
 * @param {{ dir: string, parked: { commit: string, paths: string[] } }} input
 * @returns {Promise<{ restored: string[], moved: string[] }>}
 */
export async function unparkFiles({ dir, parked }) {
  let [base, now, saved] = [
    await heldAt(dir, `${parked.commit}^`, parked.paths), await heldAt(dir, 'HEAD', parked.paths), await heldAt(dir, parked.commit, parked.paths),
  ];
  let changed = new Set(await changedIn(dir));
  let restored = parked.paths.filter(file => base.get(file) === now.get(file) && !changed.has(file));
  await writeFiles(dir, parked.commit, new Map(restored.map(file => [file, saved.get(file)])));
  let written = await heldNow(dir, restored);
  let wrong = restored.filter(file => written.get(file) !== saved.get(file));
  if (wrong.length) throw new Error(`${wrong.join(', ')} did not come back as saved in ${parked.commit}`);
  // A path the restart of an interrupted return already wrote holds the saved content.
  let present = await heldNow(dir, parked.paths);
  return {
    restored,
    moved: parked.paths.filter(file => present.get(file) !== saved.get(file)),
  };
}
