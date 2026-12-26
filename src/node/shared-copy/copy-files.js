// What the files of a shared copy hold, compared by Git object names, and the changes the Portal itself makes to them:
// saving the present state, parking the files of a card and bringing them back.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { commonGitDir, sanitizeToken } from '../card-worktree-location.js';
import { plainGit, plainGitOver } from '../git-command.js';
import { withFileLock } from '../ops/file-lock.js';
import { changedPaths, stageManifest, withScratchIndex } from '../workflow-commit-changes.js';
import { isCommitForbiddenPath } from '../workflow-commit-policy.js';

export const CARD_FOLDERS = 'tmp/cards';
export const ABSENT = 'absent';
const UNREADABLE = 'unreadable';
const FOLDER = 'folder';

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
  let list = await plainGitOver(['ls-tree', '-z', '--full-tree', ref], paths, dir, { env: LITERAL });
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
  if (!stat.isFile() && !stat.isSymbolicLink()) return FOLDER;
  let bytes = stat.isSymbolicLink() ? Buffer.from(await fs.readlink(location)) : await fs.readFile(location);
  let object = crypto.createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  let mode = stat.isSymbolicLink() ? '120000' : stat.mode & 0o100 ? '100755' : '100644';
  return `${mode} ${object}`;
}

// One file nobody can read must not keep all cards from working.
async function onDisk(dir, file, algorithm) {
  return contentAt(path.join(dir, file), algorithm).catch(error => {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return ABSENT;
    return UNREADABLE;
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

// A copy has the bytes only, so the mode is the one of the file.
async function storedCopy(dir, file, copy, present) {
  if (!await fs.lstat(copy).catch(() => null)) return ABSENT;
  let hashed = await plainGit(['hash-object', `--path=${file}`, '--', copy], dir);
  if (!hashed.ok) throw new Error(`the copy of ${file} cannot be read: ${hashed.stderr.trim()}`);
  return `${present.startsWith('100') ? present.split(' ')[0] : '100644'} ${hashed.stdout.trim()}`;
}

// The same with the object Git would store: line endings and filters count as in the commit, so the commit of the files
// does not change their revision. `copyOf` names the copy whose bytes count in place of a file.
async function storedNow(dir, paths, copyOf = () => null) {
  let held = await heldNow(dir, paths);
  for (let file of paths.filter(copyOf)) held.set(file, await storedCopy(dir, file, copyOf(file), held.get(file)));
  let files = paths.filter(file => !copyOf(file) && held.get(file).startsWith('100'));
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
 * The given paths that differ from the commit.
 * @param {string} dir
 * @param {string[]} paths
 * @returns {Promise<string[]>}
 */
export async function changedOf(dir, paths) {
  if (!paths.length) return [];
  let changed = new Set(await changedIn(dir));
  return paths.filter(file => changed.has(file));
}

/**
 * The given paths that are untracked files an ignore rule hides from Git.
 * @param {string} dir
 * @param {string[]} paths
 * @returns {Promise<string[]>}
 */
export async function ignoredOf(dir, paths) {
  if (!paths.length) return [];
  let hidden = await plainGitOver(['ls-files', '-z', '--others', '--ignored', '--exclude-standard'], paths, dir, { env: LITERAL });
  if (!hidden.ok) throw new Error(`the ignored files of ${dir} cannot be listed: ${hidden.stderr.trim()}`);
  let ignored = new Set(hidden.stdout.split('\0'));
  return paths.filter(file => ignored.has(file));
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
 * @param {{ commit?: string|null, onlyChanged?: boolean, copyOf?: (file: string) => string|null }} [options] `commit`: the commit that holds the files of the card;
 *   `onlyChanged` leaves out held files without a change; `copyOf`: the copy whose bytes count in place of a file on disk
 * @returns {Promise<{ key: string, paths: string[] }>}
 */
export async function filesRevision(dir, paths, { commit = null, onlyChanged = true, copyOf } = {}) {
  let files = [...paths].sort();
  if (!commit && onlyChanged) files = await changedOf(dir, files);
  let before = await heldAt(dir, commit ? `${commit}^` : 'HEAD', files);
  let after = commit ? await heldAt(dir, commit, files) : await storedNow(dir, files, copyOf);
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

// Git takes all paths of a call or none, so a refusal is narrowed down to the paths that cause it.
async function refusedPaths(paths, take) {
  if (!paths.length || await take(paths)) return [];
  if (paths.length === 1) return paths;
  let half = Math.ceil(paths.length / 2);
  return [...await refusedPaths(paths.slice(0, half), take), ...await refusedPaths(paths.slice(half), take)];
}

// Puts what the checkout holds now into the index, also that a path is gone.
async function indexPresent(dir, paths, env) {
  let refused = await refusedPaths(paths, async part => (
    await plainGit(['-c', 'core.safecrlf=false', 'update-index', '--add', '--remove', '--replace', '-z', '--stdin'], dir, { timeout: 120_000, env, input: part.join('\0') })
  ).ok);
  let there = await Promise.all(refused.map(file => fs.lstat(path.join(dir, file)).then(() => true, () => false)));
  return refused.filter((_, index) => there[index]);
}

/**
 * Saves the present changes of all cards under a private ref, without a change on disk or in the index. Files a commit
 * never carries are left out.
 * @param {string} dir
 * @param {number} at
 * @param {string[]} [held] the held paths: a new one is saved also when an ignore rule hides it
 * @returns {Promise<{ commit: string|null, unsaved: string[] }>} no commit without changes; `unsaved`: paths Git cannot take,
 *   for example a file without the right to read it or a folder that is a repository
 */
export async function saveState(dir, at, held = []) {
  let changed = [...new Set([...await changedIn(dir), ...held])].filter(file => !isCommitForbiddenPath(file));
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

// A command that locks the index. Another Git command of a run can hold it for a moment.
async function onIndex(dir, args, paths) {
  for (let attempt = 0; ; attempt += 1) {
    let done = await plainGit([...args, '--pathspec-from-file=-', '--pathspec-file-nul'], dir, { timeout: 120_000, env: LITERAL, input: paths.join('\0') });
    if (done.ok || !/index\.lock/.test(done.stderr)) return done;
    if (attempt >= 20) throw new Error(`the index of ${dir} stays locked: ${done.stderr.trim()}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/**
 * Sets the index entries of the paths back to the present commit. Git status would otherwise show a landed commit as a
 * staged reversal.
 * @param {string} dir
 * @param {string[]} paths
 * @returns {Promise<void>}
 */
export async function refreshIndex(dir, paths) {
  let reset = await onIndex(dir, ['reset', '--quiet', 'HEAD'], paths);
  if (!reset.ok) throw new Error(`the index of ${dir} cannot be refreshed: ${reset.stderr.trim()}`);
}

/**
 * Refreshes the index entries of the paths that hold what the present commit holds: after a refresh that failed they would
 * look changed for ever.
 * @param {string} dir
 * @param {string[]} paths
 * @returns {Promise<void>}
 */
export async function refreshUnchanged(dir, paths) {
  let files = await changedOf(dir, paths);
  let [now, base] = [await storedNow(dir, files), await heldAt(dir, 'HEAD', files)];
  let same = files.filter(file => now.get(file) === base.get(file));
  if (same.length) await refreshIndex(dir, same);
}

// The files whose bytes Git keeps exactly, found for all files at once.
async function exactFiles(dir, files, now) {
  let readable = files.filter(file => ![FOLDER, UNREADABLE].includes(now.get(file)));
  if (!readable.length) return [];
  let scratch = await withScratchIndex(dir, async env => {
    await indexPresent(dir, readable, env);
    return plainGit(['write-tree'], dir, { env });
  }, { fromHead: true });
  if (!scratch.ok || !scratch.value.ok) throw new Error(`the files in ${dir} cannot be saved: ${scratch.reason ?? scratch.value.stderr.trim()}`);
  let saved = await heldAt(dir, scratch.value.stdout.trim(), readable);
  return readable.filter(file => saved.get(file) === now.get(file));
}

// A tree with the exact bytes of the files, or why there is none.
async function stageExact(dir, files) {
  let scratch = await withScratchIndex(dir, env => stageOnly(dir, files, env), { fromHead: true });
  let staged = scratch.ok ? scratch.value : { ok: /** @type {const} */ (false), reason: scratch.reason };
  if (!staged.ok) return staged;
  let [saved, now] = [await heldAt(dir, staged.tree, files), await heldNow(dir, files)];
  let moved = files.filter(file => saved.get(file) !== now.get(file));
  return moved.length ? { ok: false, reason: `Git does not keep the exact bytes of ${moved.join(', ')}, or they changed while they were saved` } : staged;
}

// A file that cannot be set back is tried again. Its content needs no other branch while that branch is the newest one of
// each file: the newest is what the card gets back.
async function savedBefore(dir, files, tree, earlier) {
  let [entry, ...others] = new Set(files.map(file => earlier.findLast(({ paths }) => paths.includes(file))));
  if (!entry || others.length) return null;
  let [now, saved] = [await heldAt(dir, tree, files), await heldAt(dir, entry.commit, files)];
  return files.every(file => saved.get(file) === now.get(file)) ? entry : null;
}

/**
 * Saves the changed files of a card as a commit on a branch of their own and sets them back in the copy. Call it under the
 * lock, when no run of the card is alive. A file whose bytes cannot be saved exactly stays as it is.
 * @param {{ dir: string, paths: string[], branch: string, message: string, failed?: Map<string, string>, earlier?: { branch: string, commit: string, paths: string[] }[],
 *   onSaved: (parked: { branch: string, commit: string, paths: string[] }) => void }} input
 *   `failed`: what the files held that could not be parked, by path; they are tried again only with other content or on
 *   another commit; `earlier`: what was parked before, oldest first, used again for the same content; `onSaved` records the branch before a file changes, so an interruption loses nothing
 * @returns {Promise<{ ok: true, parked: { branch: string, commit: string, paths: string[] }|null, left: string[], reason: string|null }
 *   | { ok: false, reason: string }>} `left`: the changed files that stay, `reason`: why those tried now do
 */
export async function parkFiles({
  dir, paths, branch, message, failed = new Map(), earlier = [], onSaved,
}) {
  let changed = await changedOf(dir, paths);
  let [head, now] = [await commitAt(dir), await heldNow(dir, changed)];
  let state = file => `${head} ${now.get(file)}`;
  let tried = changed.filter(file => failed.get(file) !== state(file));
  let files = await exactFiles(dir, tried, now);
  let refused = tried.filter(file => !files.includes(file));
  refused.forEach(file => failed.set(file, state(file)));
  let left = changed.filter(file => !files.includes(file));
  let reason = refused.length ? `Git does not keep the exact bytes of ${refused.join(', ')}, or they changed while they were saved` : null;
  if (!files.length) return { ok: true, parked: null, left, reason };
  let staged = await stageExact(dir, files);
  if (!staged.ok) return { ok: false, reason: staged.reason };
  let base = await heldAt(dir, 'HEAD', files);
  // A staged edit would stay in the index. It goes first: until the files are written the edit is still on disk. With a
  // locked index the parking ends here, before anything is recorded.
  await refreshIndex(dir, files);
  let parked = await savedBefore(dir, files, staged.tree, earlier);
  if (!parked) {
    parked = { branch, commit: await commitTree(dir, staged.tree, message), paths: files };
    let created = await plainGit(['update-ref', `refs/heads/${branch}`, parked.commit, ''], dir);
    if (!created.ok) return { ok: false, reason: `the branch ${branch} cannot be made: ${created.stderr.trim()}` };
  }
  onSaved(parked);
  let kept = await writeFiles(dir, 'HEAD', base);
  if (kept.length) console.error(`[shared-copy] ${kept.join(', ')} in ${dir} could not be set back; the content is saved on ${parked.branch}`);
  kept.forEach(file => failed.set(file, state(file)));
  return { ok: true, parked, left: [...left, ...kept], reason };
}

// Git removes what stands in the way of a file it writes: a folder with all it holds, or a file where a folder has to be.
async function isPlaceFree(dir, file) {
  let parts = file.split('/');
  for (let count = 1; count <= parts.length; count += 1) {
    let stat = await fs.lstat(path.join(dir, ...parts.slice(0, count))).catch(() => null);
    if (!stat) return true;
    if (stat.isDirectory() !== count < parts.length) return false;
  }
  return true;
}

// Files are written by Git, so modes and links are restored as well. A path that cannot be written does not stop the others.
async function writeFiles(dir, source, held) {
  let left = [];
  let present = [];
  for (let [file, value] of held) {
    if (!await isPlaceFree(dir, file)) left.push(file);
    else if (value !== ABSENT) present.push(file);
    else await fs.rm(path.join(dir, file), { force: true }).catch(() => left.push(file));
  }
  let restore = async part => (await onIndex(dir, ['restore', `--source=${source}`, '--worktree'], part)).ok;
  return [...left, ...await refusedPaths(present, restore)];
}

/**
 * Gives the paths what the present commit holds, on disk and in the index. Their content has to be kept elsewhere.
 * @param {string} dir
 * @param {string[]} paths
 * @returns {Promise<string[]>} the files that could not be written
 */
export async function setBack(dir, paths) {
  await refreshIndex(dir, paths);
  return writeFiles(dir, 'HEAD', await heldAt(dir, 'HEAD', paths));
}

/**
 * Writes the parked files of a card back. A file that has another base now, or that cannot be written as it was, is left to
 * the card: it has to merge the parked content. Call it under the lock, when the card holds the paths and they have no change.
 * @param {{ dir: string, parked: { commit: string, paths: string[] } }} input
 * @returns {Promise<string[]>} the files that did not come back
 */
export async function unparkFiles({ dir, parked }) {
  let [base, now, saved] = [
    await heldAt(dir, `${parked.commit}^`, parked.paths), await heldAt(dir, 'HEAD', parked.paths), await heldAt(dir, parked.commit, parked.paths),
  ];
  let changed = new Set(await changedIn(dir));
  let free = parked.paths.filter(file => base.get(file) === now.get(file) && !changed.has(file));
  await writeFiles(dir, parked.commit, new Map(free.map(file => [file, saved.get(file)])));
  // A path the restart of an interrupted return already wrote holds the saved content.
  let present = await heldNow(dir, parked.paths);
  return parked.paths.filter(file => present.get(file) !== saved.get(file));
}
