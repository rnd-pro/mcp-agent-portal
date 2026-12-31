// What a checkout still holds of a card's work: uncommitted files and commits that are on no remote. It only reads, asks
// no network, and names no local path, because the answer goes to a shared tracker row.
import fs from 'node:fs/promises';
import path from 'node:path';

import { quotedName } from '../branch-push/capped-lines.js';
import { githubRepository } from '../branch-push/remote-branch.js';
import { missingFolderAbove } from '../card-worktree-record.js';
import { isGitRepo, plainGit } from '../git-command.js';
import { changedPaths } from '../workflow-commit-changes.js';

const TIMEOUT_MS = 30_000;
const SHOWN_FILES = 3;

/**
 * @typedef {object} HandoffCheckout
 * @property {string} path the folder the card worked in
 * @property {string} repoRoot
 * @property {string|null} branch
 * @property {string|null} baseSha the commit the card started from
 * @property {boolean} isOwn whether everything in the folder belongs to the card
 * @property {string[]} files the files of the card in a folder that is not its own, relative to that folder
 * @property {string[]} commits the commits the board recorded for the card
 * @property {boolean} [isUnlisted] the card worked in a folder of others and its files are not known
 *
 * @typedef {object} CheckoutState
 * @property {string} fact what the recipient finds
 * @property {string|null} problem what is not saved on a remote
 */

function counted(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

async function read(args, dir) {
  let result = await plainGit(args, dir, {
    timeout: TIMEOUT_MS,
    keepShallow: true,
  });
  if (!result.ok) throw new Error(`git ${args[0]} failed`);
  return result.stdout.trim();
}

function readOrNull(args, dir) {
  return read(args, dir).then(text => text || null, () => null);
}

async function repositoryName(dir, repoRoot) {
  let url = await readOrNull(['remote', 'get-url', 'origin'], dir);
  let name = url ? githubRepository(url) ?? url.split(/[/:]/).filter(Boolean).at(-1) : path.basename(repoRoot);
  return name.replace(/\.git$/, '');
}

async function unpublishedCount(dir, tips, baseSha = null) {
  if (!tips.length) return 0;
  return Number(await read(['rev-list', '--count', ...tips, '--not', '--remotes', ...(baseSha ? [baseSha] : [])], dir));
}

// Submodule commits the card pinned: a pushed commit of the repository is of no use without them.
async function submoduleProblems(dir, baseSha, head) {
  let moved = (await read(['diff', '--raw', '--no-abbrev', '--no-renames', '--ignore-submodules=none', '-z', baseSha, head], dir)).split('\0');
  let problems = [];
  for (let index = 0; index + 1 < moved.length; index += 2) {
    let [, mode, , sha] = moved[index].split(' ');
    if (mode !== '160000') continue;
    let name = moved[index + 1];
    let count = await unpublishedCount(path.join(dir, name), [sha]).catch(() => null);
    if (count === null) problems.push(`the commit of submodule ${quotedName(name)} cannot be read`);
    else if (count) problems.push(`submodule ${quotedName(name)} has ${counted(count, 'commit')} on no remote`);
  }
  return problems;
}

async function changedFiles(checkout) {
  if (!checkout.isOwn && !checkout.files.length) return [];
  let top = checkout.isOwn ? checkout.path : await read(['rev-parse', '--show-toplevel'], checkout.path);
  let prefix = checkout.isOwn ? '' : await read(['rev-parse', '--show-prefix'], checkout.path);
  let changed = await changedPaths(top, {
    timeout: TIMEOUT_MS,
    isReadOnly: true,
  });
  if (!changed.ok) throw new Error('the changes cannot be read');
  let files = changed.entries.map(entry => entry.path);
  return checkout.isOwn ? files : files.filter(file => file.startsWith(prefix) && checkout.files.includes(file.slice(prefix.length)));
}

async function inspect(checkout, dir, isPresent) {
  let { isOwn, baseSha } = checkout;
  let ref = isPresent ? 'HEAD' : `refs/heads/${checkout.branch}`;
  let head = isOwn ? await readOrNull(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir) : null;
  let changed = isPresent ? await changedFiles(checkout) : [];
  let tips = [...new Set([...(head ? [head] : []), ...checkout.commits])];
  let unpublished = await unpublishedCount(dir, tips, isOwn ? baseSha : null);
  let shown = changed.slice(0, SHOWN_FILES).map(quotedName).join(', ');
  return {
    commit: head && head !== baseSha ? head : checkout.commits.at(-1) ?? null,
    unpublished,
    problems: [
      ...(changed.length ? [`${counted(changed.length, 'uncommitted file')} (${shown}${changed.length > SHOWN_FILES ? ', ...' : ''})`] : []),
      ...(unpublished ? [`${counted(unpublished, 'commit')} on no remote`] : []),
      ...(isPresent && head && baseSha && head !== baseSha ? await submoduleProblems(dir, baseSha, head) : []),
    ],
  };
}

/**
 * @param {HandoffCheckout} checkout
 * @returns {Promise<CheckoutState|null>} null outside a Git repository
 */
export async function inspectCheckout(checkout) {
  let isPresent = await fs.access(checkout.path).then(() => true, () => false);
  let dir = isPresent ? checkout.path : checkout.repoRoot;
  if (!await isGitRepo(checkout.repoRoot)) {
    return checkout.isOwn ? {
      fact: '',
      problem: `${path.basename(checkout.repoRoot)}: the repository of a recorded checkout cannot be read`,
    } : null;
  }
  let branch = (isPresent ? await readOrNull(['symbolic-ref', '--quiet', '--short', 'HEAD'], dir) : null) ?? checkout.branch;
  let name = `${await repositoryName(checkout.repoRoot, checkout.repoRoot)}, branch ${branch ?? 'none'}`;
  try {
    if (!isPresent && await missingFolderAbove(checkout.path)) throw new Error('the folder is not reachable');
    let { commit, unpublished, problems } = await inspect(checkout, dir, isPresent);
    let saved = commit ? `commit ${commit.slice(0, 12)}, ${unpublished ? 'not pushed' : 'pushed'}` : 'no commit of this task';
    if (checkout.isUnlisted) saved += ', the files of this task there are not recorded';
    return {
      fact: `${name}, ${saved}`,
      problem: problems.length ? `${name}: ${problems.join('; ')}` : null,
    };
  } catch {
    return {
      fact: '',
      problem: `${name}: the recorded checkout cannot be read`,
    };
  }
}
