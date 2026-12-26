// Whether cards can share a checkout: not with submodules, and not with commit hooks of the repository.
import { plainGit } from '../git-command.js';
import { hookOfCommit, repositoryHook } from './commit-hooks.js';

/**
 * Why cards cannot share the files of a checkout, or null.
 * @param {string} dir a checkout of the repository
 * @param {string} [commit] judges the checkout as it would be at this commit, before it moves there
 * @returns {Promise<string|null>}
 */
export async function unsupportedReason(dir, commit) {
  let modules = await plainGit(commit ? ['ls-tree', '-r', '-z', commit] : ['ls-files', '--stage', '-z'], dir, { timeout: 30_000 });
  if (!modules.ok) return `its files cannot be listed: ${modules.stderr.trim()}`;
  if (modules.stdout.split('\0').some(line => line.startsWith('160000 '))) return 'it has submodules, whose files cannot be held one by one yet';
  // A hook of the repository can stash, reset or rewrite the uncommitted files of other cards.
  let hook = commit ? await hookOfCommit(dir, commit) : await repositoryHook(dir);
  return hook && `it has a commit hook of its own (${hook}), which could change the files of all cards`;
}
