// The shared copy of a repository: one worktree on one branch, in the place where the copies of cards are made.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { commonGitDir, isCheckoutOf, managedCopyNames } from '../card-worktree-location.js';
import { markWorktree, readWorktreeOwner, worktreeAdminDir } from '../card-worktree-record.js';
import { git, plainGit } from '../git-command.js';
import { excludeInWorktree, excludeLocalArtifacts } from '../workflow-worktree-excludes.js';
import { excludeWorktreeRoot, linkNodeModules, resolveBaseRef } from '../workflow-worktree.js';
import { prepareWorktreePath } from '../workspace-lifecycle/worktree.js';
import { CARD_FOLDERS, changedIn, withCopyLock } from './copy-files.js';
import { copiesOf, setCopyLimit, SHARED_BRANCH, withinCopyLimit } from './copy-limit.js';

const COPY_NAME = 'shared';
const CLAIMS_FILE = 'agent-portal-claims.json';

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
 * Why the cards of a repository cannot share a copy yet, or null.
 * @param {string} repoRoot
 * @returns {Promise<string|null>}
 */
async function unsupportedReason(repoRoot) {
  let modules = await plainGit(['ls-files', '--stage', '-z'], repoRoot, { timeout: 30_000 });
  if (!modules.ok) return `its files cannot be listed: ${modules.stderr.trim()}`;
  if (modules.stdout.split('\0').some(line => line.startsWith('160000 '))) return 'it has submodules, whose files cannot be held one by one yet';
  let manifest = await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8').then(JSON.parse).catch(() => null);
  // After a failed check it resets the whole checkout and applies a stash: an edit of another card in that moment is lost.
  let usesResets = manifest && (manifest['lint-staged'] || manifest.dependencies?.['lint-staged'] || manifest.devDependencies?.['lint-staged']);
  return usesResets ? 'its commit hook uses lint-staged, which resets the files of the whole checkout' : null;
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
  let unsupported = await unsupportedReason(repoRoot);
  if (unsupported) return { ok: false, reason: `${repoRoot} cannot have a shared copy: ${unsupported}. Set the project back to own copies` };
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
      if (await readWorktreeOwner(copyPath) !== owner) return { ok: false, reason: `${copyPath} belongs to another installation` };
    } else {
      copyPath = await add(main, baseRef);
    }
    copyPath = await fs.realpath(copyPath);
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
    let hasBranch = (await plainGit(['rev-parse', '--verify', '--quiet', `refs/heads/${SHARED_BRANCH}`], main)).ok;
    let added = await git(['worktree', 'add', ...(hasBranch ? [target, SHARED_BRANCH] : ['-b', SHARED_BRANCH, target, baseRef])], main);
    if (!added.ok) throw new Error(`git worktree add failed: ${(added.stderr || added.stdout).trim()}`);
    await excludeWorktreeRoot(main, path.dirname(target));
    await markWorktree(target, { owner, repoRoot: main, baseRef });
    return target;
  }
}
