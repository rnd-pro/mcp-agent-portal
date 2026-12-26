// A mark beside the shared copy from before it moves to its base until the move has ended. After an interruption it tells
// the files of the base, which no card holds either, from the work of someone.
import fs from 'node:fs/promises';
import path from 'node:path';

import { worktreeAdminDir } from '../card-worktree-record.js';
import { plainGit } from '../git-command.js';
import { writeJsonAtomic } from '../ops/file-lock.js';
import { ABSENT, changedIn, heldAt, heldNow, setBack } from './copy-files.js';

const MARK = 'agent-portal-base-move.json';
// Keeps a merge commit that no branch has yet from being collected while the mark names it.
const KEPT_REF = 'refs/agent-portal/base-move';

/**
 * @typedef {object} InterruptedMove
 * @property {string|null} lock the index lock that is still there. Git does not say whose it is, so nothing here removes it
 * @property {string[]} files the paths of the move that differ from the commit of the copy
 * @property {string[]} whole those of them that hold exactly what the base has
 * @property {string|null} mark the mark whose commits cannot be read any more: `files` are all changes then, and nothing says whose they are
 */

async function placeOf(dir, name) {
  let adminDir = await worktreeAdminDir(dir);
  if (!adminDir) throw new Error(`the Git record of ${dir} cannot be read`);
  return path.join(adminDir, name);
}

async function movedPaths(dir, from, to) {
  let diff = await plainGit(['diff-tree', '-r', '-z', '--no-renames', '--name-only', from, to], dir, { timeout: 30_000 });
  if (!diff.ok) throw new Error(`the files between ${from} and ${to} cannot be listed: ${diff.stderr.trim()}`);
  return diff.stdout.split('\0').filter(Boolean);
}

/**
 * Call it when the copy has no change.
 * @param {string} dir
 * @param {string} from
 * @param {string} to
 * @returns {Promise<void>}
 */
export async function markMove(dir, from, to) {
  let files = await movedPaths(dir, from, to);
  let [old, now] = [await heldAt(dir, from, files), await heldNow(dir, files)];
  // Ignored files in the way: Git refuses to overwrite them, and they are not of the move.
  let before = files.filter(file => old.get(file) === ABSENT && now.get(file) !== ABSENT);
  let kept = await plainGit(['update-ref', KEPT_REF, to], dir);
  if (!kept.ok) throw new Error(`${to} cannot be kept: ${kept.stderr.trim()}`);
  writeJsonAtomic(await placeOf(dir, MARK), { from, to, before });
}

/**
 * @param {string} dir
 * @returns {Promise<void>}
 */
export async function endMove(dir) {
  await fs.rm(await placeOf(dir, MARK), { force: true });
  await plainGit(['update-ref', '-d', KEPT_REF], dir);
}

/**
 * It only reads.
 * @param {string} dir
 * @returns {Promise<InterruptedMove|null>}
 */
export async function interruptedMove(dir) {
  let place = await placeOf(dir, MARK);
  let mark = await fs.readFile(place, 'utf8').then(JSON.parse).catch(() => null);
  if (!mark) return null;
  let { from, to, before } = mark;
  if ((await plainGit(['merge-base', '--is-ancestor', to, 'HEAD'], dir, { keepShallow: true })).ok) return null;
  let changed = new Set(await changedIn(dir));
  let lockFile = await placeOf(dir, 'index.lock');
  let lock = await fs.access(lockFile).then(() => lockFile, () => null);
  let commits = await plainGit(['rev-parse', '--verify', '--quiet', `${from}^{tree}`], dir);
  if (commits.ok) commits = await plainGit(['rev-parse', '--verify', '--quiet', `${to}^{tree}`], dir);
  if (!commits.ok) return { lock, files: [...changed], whole: [], mark: place };
  let paths = await movedPaths(dir, from, to);
  let [old, next, head, now] = [await heldAt(dir, from, paths), await heldAt(dir, to, paths), await heldAt(dir, 'HEAD', paths), await heldNow(dir, paths)];
  // A path that a card has committed since is no longer of the move.
  let open = paths.filter(file => head.get(file) === old.get(file));
  let whole = open.filter(file => now.get(file) === next.get(file) && !before.includes(file));
  return {
    lock,
    files: open.filter(file => changed.has(file) || whole.includes(file)),
    whole,
    mark: null,
  };
}

/**
 * Sets back the files that are provably of the interrupted move. Call it under the lock of the copy, when no card holds a file.
 * @param {string} dir
 * @returns {Promise<InterruptedMove|null>} what is left for a person; null: nothing
 */
export async function repairMove(dir) {
  let found = await interruptedMove(dir);
  if (found?.lock) return found;
  if (found?.whole.length) {
    await setBack(dir, found.whole).catch(error => console.error(`[shared-copy] an interrupted move in ${dir} was not set back: ${error.message}`));
    found = await interruptedMove(dir);
  }
  if (found?.files.length) return found;
  await endMove(dir);
  return null;
}
