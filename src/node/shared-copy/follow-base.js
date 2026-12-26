// Brings the newer commits of the base branch into a shared copy that nobody uses. Commits of cards stay as they are: beside
// them the base comes in with a merge commit, which names no card.
import { plainGit } from '../git-command.js';
import { changedIn } from './copy-files.js';
import { endMove, markMove, repairMove } from './interrupted-move.js';
import { unsupportedReason } from './supported-state.js';

const SHOWN_FILES = 20;

/**
 * Why the copy still lacks commits of its base.
 * @typedef {object} BaseGap
 * @property {string} ref the branch the base is from
 * @property {string|null} base the commit of the base that is not in the copy; null when it cannot be read
 * @property {number|null} behind the missing commits
 * @property {'busy'|'interrupted'|'changed'|'conflict'|'unsupported'|'failed'} reason
 * @property {string[]} files the changed or conflicting files
 * @property {string|null} detail what Git answered, what is not supported, or the index lock of the interrupted move
 * @property {string|null} [mark] the mark of an interrupted move whose commits are gone
 */

/**
 * The caller holds the lock of the copy.
 * @param {string} dir
 * @param {{ name: string, sha: string|null }} newest the commit of the base to follow
 * @param {() => boolean} isFree no card holds a file and no run works in the copy
 * @returns {Promise<BaseGap|null>} null: the copy has every commit of the base
 */
export async function followBase(dir, { name, sha }, isFree) {
  let gap = { ref: name, base: null, behind: null };
  let stay = (reason, { files = [], detail = null } = {}) => ({ ...gap, reason, files, detail });
  let failed = result => stay('failed', {
    detail: (result.stderr || result.stdout).trim().slice(0, 500) || (result.error?.signal ? `it was ended by ${result.error.signal}` : 'it gave no reason'),
  });
  let interrupted = ({ files, lock, mark }) => ({ ...stay('interrupted', { files, detail: lock }), mark });
  let ask = (args, timeout) => plainGit(args, dir, { keepShallow: true, timeout });

  let heads = await ask(['rev-parse', `${sha ?? name}^{commit}`, 'HEAD']);
  if (!heads.ok) return failed(heads);
  let [base, head] = heads.stdout.trim().split('\n');
  let counts = await ask(['rev-list', '--left-right', '--count', `${base}...${head}`]);
  if (!counts.ok) return failed(counts);
  let [behind, own] = counts.stdout.trim().split(/\s+/).map(Number);
  gap = { ref: name, base, behind };
  if (!isFree()) return behind ? stay('busy') : null;
  // Also when the base went back meanwhile to what the copy has.
  let left = await repairMove(dir);
  if (left) return interrupted(left);
  if (!behind) return null;
  let changed = await changedIn(dir);
  if (changed.length) return stay('changed', { files: changed });

  let target = base;
  if (own) {
    // Written to the object store only: a conflict or an end of the process leaves the copy untouched.
    let merged = await ask(['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', head, base], 60_000);
    let [tree, ...files] = merged.stdout.split('\0').filter(Boolean);
    if (merged.code === 1 && files.length) return stay('conflict', { files });
    if (!merged.ok) return failed(merged);
    let commit = await ask(['commit-tree', tree, '-p', head, '-p', base, '-m', 'chore: merge the base branch into the shared copy']);
    if (!commit.ok) return failed(commit);
    target = commit.stdout.trim();
  }
  // Checked before the move: afterwards no card could start in the copy.
  let unsupported = await unsupportedReason(dir, target);
  if (unsupported) return stay('unsupported', { detail: unsupported });
  if (!isFree()) return stay('busy');
  let unmarked = await markMove(dir, head, target).then(() => null, error => error);
  if (unmarked) return stay('failed', { detail: `its move cannot be recorded: ${unmarked.message}` });
  let moved = await ask(['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', target], 120_000);
  // A refusal of Git, not an interruption.
  let isRefused = moved.code > 0 && !(await changedIn(dir)).length;
  if (moved.ok || isRefused) await endMove(dir);
  else left = await repairMove(dir);
  if (left) return interrupted(left);
  return moved.ok ? null : failed(moved);
}

/**
 * @param {BaseGap} gap
 * @returns {string}
 */
export function baseGapText({ ref, behind, reason, files, detail, mark }) {
  let names = `${files.slice(0, SHOWN_FILES).join(', ')}${files.length > SHOWN_FILES ? ` and ${files.length - SHOWN_FILES} more` : ''}`;
  let causes = {
    interrupted: detail
      ? `an earlier move to it was interrupted or still runs: ${detail} is there. When no Git process works in the copy, a person removes that file, and the next start goes on`
      : mark ? `an earlier move to it was interrupted, and its commit is gone, so nothing says whether ${names} came from it. No card claims these files. A person `
        + `settles them and then removes ${mark}`
      : `an earlier move to it was interrupted and left ${names} unfinished. This is no work of a card, so no card claims it. A person compares these `
        + 'files with the commit of the copy and sets them back',
    unsupported: `${ref} cannot be shared: ${detail}. Nothing was changed, and cards go on with the state before it`,
    busy: 'cards hold files or runs work in it. It follows at the next start of a card when it is free',
    changed: `it has changed files no card holds: ${names}`,
    conflict: `its own commits conflict in ${names}. Nothing was changed. A person merges ${ref} into the shared branch, or a card brings these files in line with it`,
    failed: `Git did not bring it in: ${detail}`,
  };
  return `The shared copy is ${behind ?? 'an unknown number of'} commits behind ${ref}, because ${causes[reason]}.`;
}
