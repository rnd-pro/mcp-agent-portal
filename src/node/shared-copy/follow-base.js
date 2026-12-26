// Brings the newer commits of the base branch into a shared copy that nobody uses. Commits of cards stay as they are: beside
// them the base comes in with a merge commit, which names no card.
//
// The base is the local branch of the main checkout. The integration goes there, the copies of single cards start there, and
// it needs no network. It can be behind its remote: only a person or a publication moves it.
import { plainGit } from '../git-command.js';
import { changedIn } from './copy-files.js';

const SHOWN_FILES = 20;

/**
 * Why the copy still lacks commits of its base.
 * @typedef {object} BaseGap
 * @property {string|null} base the commit of the base that is not in the copy; null when it cannot be read
 * @property {number|null} behind the missing commits
 * @property {'busy'|'changed'|'conflict'|'failed'} reason
 * @property {string[]} files the changed or conflicting files
 * @property {string|null} detail what Git answered
 */

/**
 * The caller holds the lock of the copy.
 * @param {string} dir
 * @param {string} baseRef
 * @param {() => boolean} isFree no card holds a file and no run works in the copy
 * @returns {Promise<BaseGap|null>} null: the copy has every commit of the base
 */
export async function followBase(dir, baseRef, isFree) {
  let gap = { base: null, behind: null };
  let stay = (reason, { files = [], detail = null } = {}) => ({ ...gap, reason, files, detail });
  let failed = result => stay('failed', { detail: (result.stderr || result.stdout).trim().slice(0, 500) || 'Git gave no reason' });
  let ask = (args, timeout) => plainGit(args, dir, { keepShallow: true, timeout });

  let heads = await ask(['rev-parse', `${baseRef}^{commit}`, 'HEAD']);
  if (!heads.ok) return failed(heads);
  let [base, head] = heads.stdout.trim().split('\n');
  let counts = await ask(['rev-list', '--left-right', '--count', `${base}...${head}`]);
  if (!counts.ok) return failed(counts);
  let [behind, own] = counts.stdout.trim().split(/\s+/).map(Number);
  if (!behind) return null;
  gap = { base, behind };
  if (!isFree()) return stay('busy');
  let changed = await changedIn(dir);
  if (changed.length) return stay('changed', { files: changed });

  let target = base;
  if (own) {
    // Written to the object store only: a conflict or an end of the process leaves the copy untouched.
    let merged = await ask(['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', head, base], 60_000);
    let [tree, ...files] = merged.stdout.split('\0').filter(Boolean);
    if (merged.code === 1 && files.length) return stay('conflict', { files });
    if (!merged.ok) return failed(merged);
    let commit = await ask(['commit-tree', tree, '-p', head, '-p', base, '-m', `chore: merge ${baseRef} into the shared copy`]);
    if (!commit.ok) return failed(commit);
    target = commit.stdout.trim();
  }
  if (!isFree()) return stay('busy');
  let moved = await ask(['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', target], 120_000);
  return moved.ok ? null : failed(moved);
}

/**
 * @param {BaseGap} gap
 * @param {string} baseRef
 * @returns {string}
 */
export function baseGapText({ behind, reason, files, detail }, baseRef) {
  let names = `${files.slice(0, SHOWN_FILES).join(', ')}${files.length > SHOWN_FILES ? ` and ${files.length - SHOWN_FILES} more` : ''}`;
  let causes = {
    busy: 'cards hold files or runs work in it. It follows at the next start of a card when it is free',
    changed: `it has changed files no card holds: ${names}`,
    conflict: `its own commits conflict in ${names}. Nothing was changed. A person merges ${baseRef} into the shared branch, or a card brings these files in line with it`,
    failed: `Git refused: ${detail}`,
  };
  return `The shared copy is ${behind ?? 'an unknown number of'} commits behind ${baseRef}, because ${causes[reason]}.`;
}
