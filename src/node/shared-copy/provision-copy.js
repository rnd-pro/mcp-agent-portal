// The shared copy of a repository: one worktree on one branch, in the place where the copies of cards are made.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { commonGitDir, isCheckoutOf, managedCopyNames } from '../card-worktree-location.js';
import { markWorktree, readWorktreeOwner, worktreeAdminDir } from '../card-worktree-record.js';
import { git, plainGit } from '../git-command.js';
import { writeJsonAtomic } from '../ops/file-lock.js';
import { excludeInWorktree, excludeLocalArtifacts } from '../workflow-worktree-excludes.js';
import { excludeWorktreeRoot, linkNodeModules, resolveBaseRef } from '../workflow-worktree.js';
import { prepareWorktreePath } from '../workspace-lifecycle/worktree.js';
import { repositoryHook } from './commit-hooks.js';
import { CARD_FOLDERS, changedIn, saveState, withCopyLock } from './copy-files.js';
import { copiesOf, setCopyLimit, SHARED_BRANCH, withinCopyLimit } from './copy-limit.js';

const COPY_NAME = 'shared';
const CLAIMS_FILE = 'agent-portal-claims.json';
// Stands in the common Git folder from before the copy is added until it has its owner.
const START_MARK = 'agent-portal-shared-copy-start.json';

/**
 * @typedef {object} SharedCopy
 * @property {string} id
 * @property {string} repository the common Git folder
 * @property {string} repoRoot the main checkout
 * @property {string} path
 * @property {string} branch
 * @property {string|null} baseRef
 * @property {string} claimsFile the list the run guards read
 */

/**
 * @param {string} repoRoot
 * @returns {Promise<{ id: string, repository: string }|null>} what names the shared copy of a repository; null outside Git
 */
export async function copyIdOf(repoRoot) {
  let repository = await commonGitDir(repoRoot);
  return repository && {
    id: crypto.createHash('sha256').update(repository).digest('hex').slice(0, 16),
    repository,
  };
}

/**
 * @param {Record<string, any>|null|undefined} projects
 * @param {string} id
 * @returns {Promise<string[]>} the other projects with the repository of this one that have another setting
 */
export async function copySettingWarnings(projects, id) {
  let setting = project => project.workingCopy ?? 'own';
  let changed = projects?.[id];
  let repository = changed?.path && (await copyIdOf(changed.path))?.repository;
  let warnings = [];
  for (let project of Object.values(projects ?? {})) {
    if (!repository || project.id === id || !project.path || setting(project) === setting(changed)) continue;
    if ((await copyIdOf(project.path))?.repository !== repository) continue;
    warnings.push(`Project ${project.name ?? project.id} has the same repository and workingCopy=${setting(project)}. While one of them shares a copy, `
      + 'no card of the other gets a new copy. Give both the same setting.');
  }
  return warnings;
}

/**
 * Why the cards of a repository cannot share a copy yet, or null.
 * @param {string} repoRoot
 * @returns {Promise<string|null>}
 */
async function unsupportedReason(repoRoot) {
  let modules = await plainGit(['ls-files', '--stage', '-z'], repoRoot, { timeout: 30_000 });
  if (!modules.ok) return `its files cannot be listed: ${modules.stderr.trim()}`;
  if (modules.stdout.split('\0').some(line => line.startsWith('160000 '))) return 'it has submodules, whose files cannot be held one by one yet';
  return hookReason(repoRoot);
}

// A hook of the repository can stash, reset or rewrite the uncommitted files of other cards.
async function hookReason(dir) {
  let hook = await repositoryHook(dir);
  return hook && `it has a commit hook of its own (${hook}), which could change the files of all cards`;
}

// Nothing of a card is in the copy: it may follow the base. Otherwise its commit stays.
async function followBase(copyPath, baseRef, isFree) {
  let behind = await plainGit(['rev-list', '--left-right', '--count', `${baseRef}...HEAD`], copyPath, { keepShallow: true });
  let [ahead, own] = behind.stdout.trim().split(/\s+/).map(Number);
  if (!behind.ok || !ahead || own || (await changedIn(copyPath)).length || !isFree()) return;
  await git(['merge', '--ff-only', '--quiet', baseRef], copyPath, { timeout: 60_000 });
}

/**
 * Makes the shared copy of a repository, or finds it.
 * @param {{ repoRoot: string, worktreeRoot: string, projectsRoot: string|null, owner: string, mayFollow: (id: string) => boolean,
 *   knownBase: (id: string) => string|null }} input
 *   `mayFollow`: no card holds a file and no run works in the copy; `knownBase`: the base branch the copy was made with, which
 *   stays when the main checkout is on another branch later
 * @returns {Promise<{ ok: true, copy: SharedCopy } | { ok: false, reason: string }>}
 */
export async function provisionSharedCopy({ repoRoot, worktreeRoot, projectsRoot, owner, mayFollow, knownBase }) {
  let named = await copyIdOf(repoRoot);
  if (!named) return { ok: false, reason: `${repoRoot} is no Git repository` };
  let startMark = path.join(named.repository, START_MARK);
  let unsupported = reason => ({ ok: false, reason: `${repoRoot} cannot have a shared copy: ${reason}. Set the project back to own copies` });
  let reason = await unsupportedReason(repoRoot);
  if (reason) return unsupported(reason);
  await setCopyLimit(repoRoot, true);
  let { value, refusal } = /** @type {any} */ (await withinCopyLimit(repoRoot, () => findOrAdd(), { isShared: true }));
  return refusal ? { ok: false, reason: refusal } : value;

  async function findOrAdd() {
    let copies = await copiesOf(repoRoot);
    let main = copies[0].path;
    let baseRef = knownBase(named.id) ?? await resolveBaseRef(main);
    if (!baseRef) return { ok: false, reason: `${main} has no commit to start from` };
    let existing = copies.find(copy => copy.branch === SHARED_BRANCH);
    let copyPath = existing ? existing.path : null;
    if (copyPath) {
      if (!await isCheckoutOf(repoRoot, copyPath, SHARED_BRANCH)) {
        return { ok: false, reason: `the shared copy ${copyPath} is missing or is not on ${SHARED_BRANCH}. Its work stays in Git; connect or restore the folder` };
      }
      let marked = await readWorktreeOwner(copyPath);
      if (!marked && await isOwnStart(copyPath)) await finishStart(main, copyPath, baseRef);
      else if (marked !== owner) return { ok: false, reason: `${copyPath} belongs to another installation` };
    } else {
      copyPath = await add(main, baseRef);
    }
    copyPath = await fs.realpath(copyPath);
    // The branch of the copy can bring other hook files than the main checkout.
    let hook = await hookReason(copyPath);
    if (hook) return unsupported(hook);
    await linkNodeModules(main, copyPath);
    await excludeLocalArtifacts(copyPath);
    await excludeInWorktree(copyPath, `/${CARD_FOLDERS}/`);
    let isFree = () => mayFollow(named.id);
    if (isFree()) await withCopyLock(copyPath, () => followBase(copyPath, baseRef, isFree));
    let adminDir = await worktreeAdminDir(copyPath);
    if (!adminDir) return { ok: false, reason: `the Git record of ${copyPath} cannot be read` };
    return {
      ok: true,
      copy: {
        ...named,
        repoRoot: main,
        path: copyPath,
        branch: SHARED_BRANCH,
        baseRef,
        claimsFile: path.join(adminDir, CLAIMS_FILE),
      },
    };
  }

  async function add(main, baseRef) {
    let target = projectsRoot
      ? await prepareWorktreePath({ projectsRoot, ...await managedCopyNames(main, COPY_NAME) })
      : path.join(worktreeRoot, COPY_NAME);
    writeJsonAtomic(startMark, { owner, path: target });
    await addAt(main, target, baseRef);
    return target;
  }

  async function addAt(main, target, baseRef) {
    let hasBranch = (await plainGit(['rev-parse', '--verify', '--quiet', `refs/heads/${SHARED_BRANCH}`], main)).ok;
    let added = await git(['worktree', 'add', ...(hasBranch ? [target, SHARED_BRANCH] : ['-b', SHARED_BRANCH, target, baseRef])], main);
    if (!added.ok) await fs.rm(startMark, { force: true });
    if (!added.ok) throw new Error(`git worktree add failed: ${(added.stderr || added.stdout).trim()}`);
    await giveOwner(main, target, baseRef);
  }

  async function giveOwner(main, target, baseRef) {
    await excludeWorktreeRoot(main, path.dirname(target));
    await markWorktree(target, { owner, repoRoot: main, baseRef });
    if (await readWorktreeOwner(target) !== owner) throw new Error(`the owner of ${target} cannot be written`);
    await fs.rm(startMark, { force: true });
  }

  async function isOwnStart(copyPath) {
    let start = await fs.readFile(startMark, 'utf8').then(JSON.parse).catch(() => null);
    return start?.owner === owner && await fs.realpath(start.path).catch(() => null) === await fs.realpath(copyPath);
  }

  // The process ended while this installation made the copy, so no card has worked in it. A checkout that is not whole is
  // made again.
  async function finishStart(main, copyPath, baseRef) {
    if (!(await changedIn(copyPath)).length) return giveOwner(main, copyPath, baseRef);
    await saveState(copyPath, Date.now());
    let removed = await git(['worktree', 'remove', '--force', '--force', copyPath], main, { timeout: 60_000 });
    if (!removed.ok) throw new Error(`the unfinished shared copy ${copyPath} cannot be made again: ${removed.stderr.trim()}`);
    return addAt(main, copyPath, baseRef);
  }
}
