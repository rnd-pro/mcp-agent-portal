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
 * @property {boolean} hasRecord whether the commits of the card are checked on their own
 * @property {boolean} mayBeCleaned the board may have removed the folder, which it does only after a check
 * @property {boolean} isDropped a rejected or cancelled part: its uncommitted files are only counted
 * @property {string|null} branch
 * @property {string|null} baseSha the commit the card started from
 * @property {boolean} isOwn whether everything in the folder and on the branch belongs to the card
 * @property {string[]} files the files of the card in a folder that is not its own
 * @property {string[]} foreign the files there that other cards hold now
 * @property {RecordedCommit[]} commits the commits the board recorded for the card
 * @property {string[]|null} delivered the commits that brought the finished work to its target branch
 * @property {string[]} pushedPins submodule commits the board has pushed
 *
 * @typedef {object} CheckoutState
 * @property {string} repository
 * @property {string|null} branch
 * @property {string|null} commit the newest commit of the card
 * @property {boolean} isByFiles the commit was found by the files of the card, so it can be older or by somebody else
 * @property {{ dir: string, sha: string, branch: string|null }[]} tips commits a remote has to confirm
 * @property {string[]} problems what is not saved on a remote
 * @property {number} loose uncommitted files that may or may not belong to the task
 * @property {number} looseStashes stashes of the same kind
 * @property {number} unread repositories that cannot be read and may have nothing to do with the task
 * @property {boolean} isMissing the folder is gone, so nothing can be saved
 * @property {boolean} hasUnpushedRecord a recorded commit is on no remote
 */

/** A reason that may be shown on the row. */
class Unreadable extends Error {}

/** Nothing is left that could be saved. */
class Missing extends Unreadable {}

/** @returns {CheckoutState} */
function emptyState(repository, branch = null) {
  return {
    repository,
    branch,
    commit: null,
    isByFiles: false,
    tips: [],
    problems: [],
    loose: 0,
    looseStashes: 0,
    unread: 0,
    isMissing: false,
    hasUnpushedRecord: false,
  };
}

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

// The place of a file whose folders may be links or not exist yet.
async function realPlace(file) {
  let above = path.dirname(file);
  if (above === file) return file;
  let real = await isThere(above) ? await fs.realpath(above) : await realPlace(above);
  return path.join(real, path.basename(file));
}

function isInside(folder, file) {
  let relative = path.relative(folder, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

// A pattern stands for the folder above it.
function withoutPattern(file) {
  let fixed = file.split(/[*?{]/)[0];
  return fixed === file ? file : fixed.slice(0, fixed.lastIndexOf('/') + 1);
}

// A declared folder stands for everything in it.
function matcherOf(top, places) {
  let keys = places.filter(place => isInside(top, place)).map(place => fileKey(path.relative(top, place).split(path.sep).join('/')));
  return file => keys.some(key => !key || fileKey(file) === key || fileKey(file).startsWith(`${key}/`));
}

// A relative name is meant from the folder of the run or from the repository.
function placesOf(files, dir, top) {
  return Promise.all(files.flatMap(file => [dir, top].map(from => realPlace(path.resolve(from, withoutPattern(file))))));
}

async function newestCommit(top, places) {
  let names = places.filter(place => isInside(top, place)).map(place => `:(top,literal)${path.relative(top, place)}`);
  return names.length ? (await read(['log', '-1', '--format=%H', '--', ...names], top)).trim() || null : null;
}

async function stashCount(dir, branches) {
  let names = (await read(['stash', 'list', '-z', '--format=%gs'], dir)).split('\0');
  return names.filter(name => branches.includes(name.match(/^(?:WIP on|On) (.+?): /)?.[1])).length;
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

async function repositoryDir({ path: folder, repositories, commits, delivered, branch, isOwn, hasRecord, mayBeCleaned }) {
  if (folder && await isThere(folder)) return folder;
  if (folder && await missingFolderAbove(folder)) throw new Missing('the folder of a run is missing');
  if (hasRecord) return null;
  let found = [];
  for (let dir of new Set(repositories)) if (await isThere(dir) && !await isOutsideGit(dir)) found.push(dir);
  for (let dir of found) {
    let held = await Promise.all(commits.map(commit => holdsCommit(dir, commit.sha)));
    if (held.every(Boolean) && (commits.length || delivered || isOwn && await branchTip(dir, branch))) return dir;
  }
  if (commits.length || delivered) throw new Unreadable('a recorded commit cannot be found');
  if (mayBeCleaned) return null;
  throw new Missing('the folder of a run is missing and no commit of it is recorded');
}

function changesOf(changes, place) {
  if (!changes.has(place)) {
    changes.set(place, changedPaths(place, {
      timeout: TIMEOUT_MS,
      isReadOnly: true,
    }));
  }
  return changes.get(place);
}

async function folderState(checkout, changes, dir, branches) {
  let top = (await read(['rev-parse', '--show-toplevel'], dir)).replace(/\n$/, '');
  // Without its own Git link a copy would answer with the repository around it.
  let changed = await changesOf(changes, checkout.isOwn ? checkout.path : top);
  if (!changed.ok) throw new Error('the changes cannot be read');
  let files = changed.entries.map(entry => entry.path);
  let stashes = await stashCount(dir, branches);
  if (checkout.isOwn) {
    return {
      files: checkout.isDropped ? [] : files,
      stashes,
      loose: checkout.isDropped ? files.length : 0,
      looseStashes: 0,
    };
  }
  let places = await placesOf(checkout.files, dir, top);
  let isOfCard = matcherOf(top, places);
  let free = files.filter(file => !checkout.foreign.includes(file));
  // Among the commits of others only the ones with files of the card count.
  let committed = places.length ? (await read(['log', '--format=', '--name-only', '--no-renames', '-z', 'HEAD', '--not', '--remotes'], top)).split('\0') : [];
  let unpushed = [...new Set(committed.filter(file => file && isOfCard(file)))];
  return {
    files: free.filter(isOfCard),
    unpushed,
    touched: unpushed.length ? null : await newestCommit(top, places),
    stashes: 0,
    loose: free.filter(file => !isOfCard(file)).length,
    looseStashes: stashes,
  };
}

async function inspect(checkout, changes, dir, repository) {
  let { isOwn, commits, delivered, baseSha } = checkout;
  let isPresent = dir === checkout.path;
  let head = isPresent && isOwn ? (await read(['rev-parse', '--verify', 'HEAD^{commit}'], dir)).trim() : null;
  let tip = isOwn ? await branchTip(dir, checkout.branch) : null;
  let current = isPresent ? (await plainGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], dir)).stdout.trim() : '';
  let branches = [...new Set([checkout.branch, current].filter(Boolean))];
  let folder = isPresent ? await folderState(checkout, changes, dir, branches) : {
    files: [],
    stashes: isOwn ? await stashCount(dir, branches) : 0,
    loose: 0,
    looseStashes: 0,
  };
  let recorded = delivered ?? commits.map(commit => commit.sha);
  for (let sha of recorded) if (!await holdsCommit(dir, sha)) throw new Unreadable('a recorded commit cannot be found');
  let own = delivered ? [] : [...new Set([head, tip])].filter(sha => sha && sha !== baseSha);
  let tips = [...new Set([...own, ...recorded, ...(folder.touched ? [folder.touched] : [])])];
  let unpublished = await unpublishedCount(dir, tips, isOwn && !delivered ? baseSha : null);
  let pins = delivered ? [] : [
    ...commits.flatMap(commit => commit.submodules ?? []).filter(pin => !checkout.pushedPins.includes(pin.sha)),
    ...(baseSha ? (await Promise.all(own.map(sha => pinsOf(dir, baseSha, sha)))).flat() : []),
  ];
  let pinned = [...new Map(pins.map(pin => [`${pin.path}\0${pin.sha}`, pin])).values()];
  let states = [];
  for (let pin of pinned) states.push(await pinState(pin, [dir, ...checkout.repositories]));
  let branch = (isOwn ? checkout.branch : current) || checkout.branch || current || null;
  let commit = own.at(-1) ?? folder.touched ?? recorded.at(-1) ?? null;
  return {
    ...emptyState(repository, branch),
    commit,
    isByFiles: !own.length && Boolean(folder.touched),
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
      ...(folder.unpushed?.length ? [`${counted(folder.unpushed.length, 'file')} (${shownNames(folder.unpushed)}) in commits on no remote`] : []),
      ...(folder.stashes ? [`${folder.stashes} stashed ${folder.stashes === 1 ? 'change' : 'changes'}`] : []),
      ...(unpublished ? [`${counted(unpublished, 'commit')} on no remote`] : []),
      ...states.flatMap(state => state.problem ?? []),
    ],
    loose: folder.loose,
    looseStashes: folder.looseStashes,
    hasUnpushedRecord: !delivered && Boolean(await unpublishedCount(dir, recorded)),
  };
}

// Repositories directly in a run folder that has none itself: whose changes they hold is not known.
async function looseInside(dir, changes) {
  let state = emptyState('repositories in a run folder');
  for (let name of await fs.readdir(dir)) {
    try {
      if (!await isThere(path.join(dir, name, '.git'))) continue;
      let changed = await changesOf(changes, path.join(dir, name));
      if (changed.ok) state.loose += changed.entries.length;
      else state.unread += 1;
    } catch {
      state.unread += 1;
    }
  }
  return state.loose || state.unread ? state : null;
}

/**
 * @param {HandoffCheckout} checkout
 * @param {Map<string, ReturnType<typeof changedPaths>>} changes what this look has read: many cards can work in one folder
 * @returns {Promise<CheckoutState|null>} null when it is proven that there is nothing to read
 */
export async function inspectCheckout(checkout, changes) {
  let repository = 'a repository';
  try {
    let dir = await repositoryDir(checkout);
    if (!dir) return null;
    if (await isOutsideGit(dir)) {
      if (!checkout.isOwn && !checkout.commits.length) return checkout.files.length ? null : await looseInside(dir, changes);
      throw new Error('no repository');
    }
    repository = await repositoryName(dir);
    return await inspect(checkout, changes, dir, repository);
  } catch (error) {
    return {
      ...emptyState(repository, checkout.branch),
      problems: [error instanceof Unreadable ? error.message : 'the recorded checkout cannot be read'],
      isMissing: error instanceof Missing,
    };
  }
}

// The checkout around a place, or null. A folder that cannot be read shows none.
async function repositoryAround(place) {
  for (let at = place; ; at = path.dirname(at)) {
    if (await isThere(path.join(at, '.git')).catch(() => false)) return at;
    if (at === path.dirname(at)) return null;
  }
}

async function declaredState(root, place, changes) {
  let state = emptyState('a repository');
  try {
    state.repository = await repositoryName(root);
    state.branch = (await plainGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], root)).stdout.trim() || null;
    let changed = await changesOf(changes, root);
    if (!changed.ok) throw new Error('the changes cannot be read');
    let files = changed.entries.map(entry => entry.path).filter(matcherOf(root, [place]));
    if (files.length) {
      state.problems.push(`${counted(files.length, 'uncommitted file')} (${shownNames(files)})`);
      return state;
    }
    let sha = await newestCommit(root, [place]);
    // Git ignores the file, so it cannot be committed either.
    if (!sha) return null;
    let unpublished = await unpublishedCount(root, [sha]);
    if (unpublished) state.problems.push(`${counted(unpublished, 'commit')} on no remote`);
    state.tips.push({
      dir: root,
      sha,
      branch: state.branch,
    });
  } catch {
    state.problems.push(`the checkout with the declared file ${quotedName(path.basename(place))} cannot be read`);
  }
  return state;
}

/**
 * The declared files of a card outside the folders it worked in. One in another checkout has to be saved there; one in no
 * repository is a result that stays where it is.
 * @param {{ files: string[], folders: string[], copies: string[] }} declared `folders`: where the card worked among the files of
 *   others; `copies`: its own copy and the checkout that was made from
 * @param {Map<string, ReturnType<typeof changedPaths>>} changes
 * @returns {Promise<{ states: CheckoutState[], results: { place: string, isReadable: boolean }[] }>}
 */
export async function inspectDeclared({ files, folders, copies }, changes) {
  let present = [];
  let covered = [];
  for (let folder of new Set([...folders, ...copies])) {
    let real = await realPlace(folder);
    if (folders.includes(folder) && await isThere(real).catch(() => true)) present.push(real);
    else covered.push(real);
  }
  let looked = await Promise.all(present.map(repositoryAround));
  let states = [];
  let results = [];
  for (let file of files) {
    let bases = path.isAbsolute(file) ? ['/'] : present.length ? present : copies.slice(0, 1);
    for (let base of bases) {
      let place = await realPlace(path.resolve(base, withoutPattern(file))).catch(() => path.resolve(base, withoutPattern(file)));
      if (covered.some(folder => isInside(folder, place))) continue;
      let root = await repositoryAround(place);
      if (root && looked.includes(root)) continue;
      let state = root ? await declaredState(root, place, changes) : null;
      if (state) states.push(state);
      else {
        results.push({
          place,
          isReadable: await fs.access(place, fs.constants.R_OK).then(() => true, () => false),
        });
      }
    }
  }
  return {
    states,
    results,
  };
}
