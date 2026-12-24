// Where the worktree of a card is: in the managed worktree folder of the configured workspace root, or without one in
// a folder of the repository. Copies made in either place are used where they are.
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { git } from './git-command.js';
import { REPOSITORY_COPIES_DIR_NAME, resolveManagedLayout, toIdentifier } from './workspace-lifecycle/layout.js';

/**
 * Reduce a card id (already `card-<hex>` in practice) to a path/branch-safe token. Defensive only.
 * @param {unknown} value
 * @returns {string}
 */
export function sanitizeToken(value) {
  return String(value ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[-.]+/, '') || 'card';
}

// Card worktree checkouts live here without a managed root. NOT under `.git/`: an IDE/agent harness commonly blocks all
// writes to any `/.git/` path as a sensitive-file guard, which would stop a worker from writing into its
// own worktree. A gitignored top-level dir keeps the checkouts out of `git status` and off the `.git/` path.
/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function cardWorktreeRoot(repoRoot) {
  return path.join(repoRoot, REPOSITORY_COPIES_DIR_NAME);
}

/**
 * The Git folder all worktrees of a repository share.
 * @param {string} dir
 * @returns {Promise<string|null>} null outside a repository
 */
export async function commonGitDir(dir) {
  let common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], dir, { timeout: 5000 });
  return common.ok ? fs.realpath(common.stdout.trim()).catch(() => null) : null;
}

// The main checkout names the project, so its other checkouts share the folder.
async function projectIdOf(repoRoot) {
  let common = await commonGitDir(repoRoot);
  let main = common && path.basename(common) === '.git' ? path.dirname(common) : path.resolve(repoRoot);
  return toIdentifier(path.basename(main));
}

/**
 * The identifiers a card's copy has in the managed worktree folder.
 * @param {string} repoRoot
 * @param {string} cardId
 * @returns {Promise<{ projectId: string, taskId: string }>}
 */
export async function managedCopyNames(repoRoot, cardId) {
  return {
    projectId: await projectIdOf(repoRoot),
    taskId: toIdentifier(String(cardId)),
  };
}

/**
 * The folders of this repository's card copies in the managed worktree folders.
 * @param {string} repoRoot
 * @param {string[]} projectsRoots
 * @returns {Promise<string[]>}
 */
export async function managedCardRoots(repoRoot, projectsRoots) {
  if (!projectsRoots.length) return [];
  let projectId = await projectIdOf(repoRoot);
  return projectsRoots.map(root => path.join(resolveManagedLayout(root).worktrees, projectId));
}

/**
 * Whether a folder has the name a copy of the card gets, in either place.
 * @param {string} cardId
 * @param {string} dir
 * @returns {boolean}
 */
export function isCardFolder(cardId, dir) {
  return [sanitizeToken(cardId), toIdentifier(cardId)].includes(path.basename(dir));
}

function realPath(dir) {
  try {
    return realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

/**
 * Whether one of the base repositories is a folder or lies in it, however its path is written.
 * @param {string} dir
 * @param {Iterable<string>} repoRoots
 * @returns {boolean}
 */
export function holdsRepository(dir, repoRoots) {
  let folder = realPath(dir);
  return [...repoRoots].map(realPath).some(repo => repo === folder || repo.startsWith(folder + path.sep));
}

/**
 * Whether a folder really is the checkout of a branch of this repository: Git lists a worktree by its recorded path,
 * and a link there may lead to the copy of another card or to another repository.
 * @param {string} repoRoot
 * @param {string} dir
 * @param {string} branch
 * @returns {Promise<boolean>}
 */
export async function isCheckoutOf(repoRoot, dir, branch) {
  let [own, base, head] = await Promise.all([
    commonGitDir(dir),
    commonGitDir(repoRoot),
    git(['symbolic-ref', '--quiet', 'HEAD'], dir, { timeout: 5000 }),
  ]);
  return Boolean(own) && own === base && head.stdout.trim() === `refs/heads/${branch}`;
}
