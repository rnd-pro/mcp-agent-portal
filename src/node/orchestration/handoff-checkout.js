// What a checkout still holds of a card's work: uncommitted files, stashes and commits that are on no remote. It only reads,
// and names no local path, because the answer goes to a shared tracker row. What cannot be read counts as not saved.
import fs from 'node:fs/promises';
import path from 'node:path';

import { fileKey } from '../../../packages/agent-pool-mcp/src/runner/shared-copy-guard.js';
import { quotedName } from '../branch-push/capped-lines.js';
import { githubRepository } from '../branch-push/remote-branch.js';
import { missingFolderAbove } from '../card-worktree-record.js';
import { plainGit } from '../git-command.js';
import { changedPaths } from '../workflow-commit-changes.js';

const TIMEOUT_MS = 30_000;
const SHOWN_FILES = 3;

/**
 * @typedef {object} RecordedCommit
 * @property {string} sha
 * @property {{ path: string, sha: string }[]} [submodules]
 *
 * @typedef {object} HandoffCheckout
 * @property {string|null} path the folder the card worked in; null: only its recorded commits are known
 * @property {string[]} repositories folders to look for the commits in when that folder is gone
 * @property {string|null} branch
 * @property {string|null} baseSha the commit the card started from
 * @property {boolean} isOwn whether everything in the folder and on the branch belongs to the card
 * @property {string[]} files the files of the card in a folder that is not its own
 * @property {string[]} foreign the files there that other cards hold
 * @property {RecordedCommit[]} commits the commits the board recorded for the card
 * @property {string[]|null} delivered the commits that brought the finished work to its target branch
 * @property {string[]} pushedPins submodule commits the board has pushed
 *
 * @typedef {object} CheckoutState
 * @property {string} repository
 * @property {string|null} branch
 * @property {string|null} commit the newest commit of the card
 * @property {{ dir: string, sha: string, branch: string|null }[]} tips commits a remote has to confirm
 * @property {string[]} problems what is not saved on a remote
 * @property {number} loose uncommitted files that may or may not belong to the card
 * @property {boolean} hasUnpushedRecord a recorded commit is on no remote
 */

/** A reason that may be shown on the row. */
class Unreadable extends Error {}

function counted(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function shownNames(files) {
  return files.slice(0, SHOWN_FILES).map(quotedName).join(', ') + (files.length > SHOWN_FILES ? ', ...' : '');
}

async function read(args, dir) {
  let result = await plainGit(args, dir, {
    timeout: TIMEOUT_MS,
    keepShallow: true,
  });
  if (!result.ok) throw new Error(`git ${args[0]} failed`);
  return result.stdout;
}

// Only a missing entry proves that nothing is there.
async function isThere(file) {
  try {
    await fs.stat(file);
    return true;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false;
    throw error;
  }
}

async function isOutsideGit(dir) {
  for (let at = await fs.realpath(dir); ; at = path.dirname(at)) {
    if (await isThere(path.join(at, '.git'))) return false;
    if (at === path.dirname(at)) return true;
  }
}

async function repositoryName(dir) {
  let found = await plainGit(['remote', 'get-url', 'origin'], dir);
  let url = found.ok ? found.stdout.trim() : '';
  let name = githubRepository(url) ?? url.split(/[/:\\]/).filter(Boolean).at(-1)?.replace(/\.git$/, '');
  return name || 'a repository without a remote named origin';
}

async function branchTip(dir, branch) {
  if (!branch) return null;
  let refs = await read(['for-each-ref', '--format=%(objectname) %(refname)', `refs/heads/${branch}`], dir);
  return refs.split('\n').find(line => line.endsWith(` refs/heads/${branch}`))?.split(' ')[0] ?? null;
}

async function unpublishedCount(dir, tips, baseSha = null) {
  if (!tips.length) return 0;
  return Number(await read(['rev-list', '--count', ...tips, '--not', '--remotes', ...(baseSha ? [baseSha] : [])], dir));
}

async function holdsCommit(dir, sha) {
  return (await plainGit(['cat-file', '-e', `${sha}^{commit}`], dir)).ok;
}

// The declared files of a card, as Git names them: a folder stands for everything in it, a pattern for the folder above it.
async function scopeOf(checkout, top) {
  let folders = [checkout.path, await fs.realpath(checkout.path)];
  let real = folders[1];
  let keys = checkout.files.map(file => {
    let fixed = file.split(/[*?{]/)[0];
    let plain = fixed === file ? file : fixed.slice(0, fixed.lastIndexOf('/') + 1);
    let root = path.isAbsolute(plain) ? [...folders, ...checkout.repositories].find(folder => !path.relative(folder, plain).startsWith('..')) : null;
    let target = path.resolve(real, root ? path.relative(root, plain) : plain);
    return fileKey(path.relative(top, target).split(path.sep).join('/'));
  });
  return file => keys.some(key => !key || fileKey(file) === key || fileKey(file).startsWith(`${key}/`));
}

async function stashedBy(dir, branches, isOfCard) {
  let names = (await read(['stash', 'list', '-z', '--format=%gs'], dir)).split('\0');
  let count = 0;
  for (let index = 0; index < names.length; index += 1) {
    let branch = names[index].match(/^(?:WIP on|On) (.+?): /)?.[1];
    if (!branch || !branches.includes(branch)) continue;
    let files = isOfCard ? (await read(['stash', 'show', '--name-only', '--include-untracked', '-z', `stash@{${index}}`], dir)).split('\0').filter(Boolean) : null;
    if (!files || files.some(isOfCard)) count += 1;
  }
  return count;
}

async function pinsOf(dir, baseSha, tip) {
  let moved = (await read(['diff', '--raw', '--no-abbrev', '--no-renames', '--ignore-submodules=none', '-z', baseSha, tip], dir)).split('\0');
  let pins = [];
  for (let index = 0; index + 1 < moved.length; index += 2) {
    let [, mode, , sha] = moved[index].split(' ');
    if (mode === '160000') {
      pins.push({
        path: moved[index + 1],
        sha,
      });
    }
  }
  return pins;
}

// Submodule commits the card pinned: a pushed commit of the repository is of no use without them.
async function pinState({ path: name, sha }, folders) {
  for (let folder of folders) {
    let dir = path.join(folder, name);
    if (!await isThere(path.join(dir, '.git')) || !await holdsCommit(dir, sha)) continue;
    let count = await unpublishedCount(dir, [sha]);
    return count ? {
      problem: `submodule ${quotedName(name)} has ${counted(count, 'commit')} on no remote`,
    } : {
      tip: {
        dir,
        sha,
        branch: null,
      },
    };
  }
  return {
    problem: `the commit of submodule ${quotedName(name)} cannot be read`,
  };
}

async function repositoryDir({ path: folder, repositories, commits, isOwn }) {
  if (folder && await isThere(folder)) return folder;
  if (folder && await missingFolderAbove(folder)) throw new Unreadable('the folder of the recorded checkout is not reachable');
  let found = [];
  for (let dir of new Set(repositories)) if (await isThere(dir) && !await isOutsideGit(dir)) found.push(dir);
  for (let dir of found) {
    let held = await Promise.all(commits.map(commit => holdsCommit(dir, commit.sha)));
    if (held.every(Boolean)) return dir;
  }
  if (commits.length) throw new Unreadable('a recorded commit cannot be found');
  if (isOwn && folder && !found.length) throw new Unreadable('the repository of the recorded checkout is not reachable');
  return found[0] ?? null;
}

async function folderState(checkout, look, dir, branches) {
  let top = (await read(['rev-parse', '--show-toplevel'], dir)).replace(/\n$/, '');
  // Without its own Git link a copy would answer with the repository around it.
  let changed = await look.changesOf(checkout.isOwn ? checkout.path : top);
  if (!changed.ok) throw new Error('the changes cannot be read');
  let files = changed.entries.map(entry => entry.path);
  if (checkout.isOwn) {
    return {
      files,
      loose: 0,
      stashes: await stashedBy(dir, branches, null),
    };
  }
  let isOfCard = checkout.files.length ? await scopeOf(checkout, top) : () => false;
  let foreign = new Set(checkout.foreign);
  let prefix = (await read(['rev-parse', '--show-prefix'], dir)).replace(/\n$/, '');
  return {
    files: files.filter(isOfCard),
    loose: checkout.files.length ? 0 : files.filter(file => file.startsWith(prefix) && !foreign.has(file)).length,
    stashes: checkout.files.length ? await stashedBy(dir, branches, isOfCard) : 0,
  };
}

async function inspect(checkout, look, dir, repository) {
  let { isOwn, commits, delivered, baseSha } = checkout;
  let isPresent = dir === checkout.path;
  let head = isPresent && isOwn ? (await read(['rev-parse', '--verify', 'HEAD^{commit}'], dir)).trim() : null;
  let tip = isOwn ? await branchTip(dir, checkout.branch) : null;
  if (isOwn && !isPresent && !tip && !commits.length && !delivered) {
    if (checkout.path) throw new Unreadable('the recorded branch cannot be found');
    return null;
  }
  let current = isPresent ? (await plainGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], dir)).stdout.trim() : '';
  let branches = [...new Set([checkout.branch, current].filter(Boolean))];
  let folder = isPresent ? await folderState(checkout, look, dir, branches) : {
    files: [],
    loose: 0,
    stashes: isOwn ? await stashedBy(dir, branches, null) : 0,
  };
  let recorded = delivered ?? commits.map(commit => commit.sha);
  for (let sha of recorded) if (!await holdsCommit(dir, sha)) throw new Unreadable('a recorded commit cannot be found');
  let own = delivered ? [] : [...new Set([head, tip])].filter(sha => sha && sha !== baseSha);
  let tips = [...new Set([...own, ...recorded])];
  let unpublished = await unpublishedCount(dir, tips, isOwn && !delivered ? baseSha : null);
  let pins = delivered ? [] : [
    ...commits.flatMap(commit => commit.submodules ?? []).filter(pin => !checkout.pushedPins.includes(pin.sha)),
    ...(baseSha ? (await Promise.all(own.map(sha => pinsOf(dir, baseSha, sha)))).flat() : []),
  ];
  let pinned = [...new Map(pins.map(pin => [`${pin.path}\0${pin.sha}`, pin])).values()];
  let states = [];
  for (let pin of pinned) states.push(await pinState(pin, [dir, ...checkout.repositories]));
  let branch = checkout.branch ?? (current || null);
  let commit = own.at(-1) ?? recorded.at(-1) ?? null;
  return {
    repository,
    branch,
    commit,
    tips: [
      ...tips.map(sha => ({
        dir,
        sha,
        branch,
      })),
      ...states.flatMap(state => state.tip ?? []),
    ],
    problems: [
      ...(folder.files.length ? [`${counted(folder.files.length, 'uncommitted file')} (${shownNames(folder.files)})`] : []),
      ...(folder.stashes ? [`${folder.stashes} stashed ${folder.stashes === 1 ? 'change' : 'changes'}`] : []),
      ...(unpublished ? [`${counted(unpublished, 'commit')} on no remote`] : []),
      ...states.flatMap(state => state.problem ?? []),
    ],
    loose: folder.loose,
    hasUnpushedRecord: !delivered && Boolean(await unpublishedCount(dir, recorded)),
  };
}

/**
 * What one look shares between the checkouts: many cards can work in one folder.
 */
export function createLook() {
  /** @type {Map<string, ReturnType<typeof changedPaths>>} */
  let changes = new Map();
  return {
    /** @param {string} dir */
    changesOf(dir) {
      if (!changes.has(dir)) {
        changes.set(dir, changedPaths(dir, {
          timeout: TIMEOUT_MS,
          isReadOnly: true,
        }));
      }
      return changes.get(dir);
    },
  };
}

/**
 * @param {HandoffCheckout} checkout
 * @param {ReturnType<typeof createLook>} look
 * @returns {Promise<CheckoutState|null>} null when it is proven that there is nothing to read
 */
export async function inspectCheckout(checkout, look) {
  let repository = 'a repository';
  try {
    let dir = await repositoryDir(checkout);
    // The folder of others is gone, and no commit of the card is recorded.
    if (!dir || !checkout.isOwn && dir !== checkout.path && !checkout.commits.length && !checkout.delivered) return null;
    if (await isOutsideGit(dir)) {
      if (!checkout.isOwn && !checkout.commits.length) return null;
      throw new Error('no repository');
    }
    repository = await repositoryName(dir);
    return await inspect(checkout, look, dir, repository);
  } catch (error) {
    return {
      repository,
      branch: checkout.branch,
      commit: null,
      tips: [],
      problems: [error instanceof Unreadable ? error.message : 'the recorded checkout cannot be read'],
      loose: 0,
      hasUnpushedRecord: false,
    };
  }
}
