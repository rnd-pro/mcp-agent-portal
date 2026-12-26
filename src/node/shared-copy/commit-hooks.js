// The commit hooks of a repository see the whole shared copy, where cards have edits no commit holds yet.
import fs from 'node:fs/promises';
import path from 'node:path';

import { git } from '../git-command.js';
import { ABSENT, heldAt, heldNow } from './copy-files.js';

const COMMIT_HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-merge-commit'];
export const OWN_SCOPES = ['local', 'worktree'];

/**
 * @param {string} dir a checkout of the repository
 * @param {string[]} [hooks]
 * @returns {Promise<{ setting: string|null, folder: string|null }>} a `hook.<name>.event` of the repository itself, or the
 *   folder its hook files are in; no folder when the user or the machine names another
 */
async function ownHooks(dir, hooks = COMMIT_HOOKS) {
  // Not plainGit: it switches hooks off and would name another folder.
  let [settings, place] = await Promise.all([
    git(['config', '--show-scope', '-z', '--get-regexp', '^(core\\.hookspath|hook\\..*\\.event)$'], dir),
    git(['rev-parse', '--path-format=absolute', '--git-path', 'hooks'], dir),
  ]);
  // Without any such setting git config ends with 1.
  if (!settings.ok && settings.code !== 1 || !place.ok) throw new Error(`the commit hooks of ${dir} cannot be read: ${(settings.stderr || place.stderr).trim()}`);
  let fields = settings.stdout.split('\0');
  // Without a setting the hooks are in the Git folder of the repository.
  let folderScope = 'local';
  for (let index = 0; index + 1 < fields.length; index += 2) {
    let [scope, setting] = [fields[index], fields[index + 1]];
    let [name, event] = [setting.slice(0, setting.indexOf('\n')), setting.slice(setting.indexOf('\n') + 1)];
    if (name === 'core.hookspath') folderScope = scope;
    else if (OWN_SCOPES.includes(scope) && hooks.includes(event)) return { setting: `${name}=${event}`, folder: null };
  }
  return { setting: null, folder: OWN_SCOPES.includes(folderScope) ? place.stdout.trim() : null };
}

/**
 * A commit hook the repository itself brings, as a file or as a `hook.<name>.event` of its configuration, or null. Hooks of
 * the user or the machine are not meant.
 * @param {string} dir a checkout of the repository
 * @param {string[]} [hooks] the names to look for instead of the commit hooks
 * @returns {Promise<string|null>}
 */
export async function repositoryHook(dir, hooks = COMMIT_HOOKS) {
  let { setting, folder } = await ownHooks(dir, hooks);
  if (!folder) return setting;
  for (let name of hooks) {
    let file = path.join(folder, name);
    let isHook = await fs.stat(file).then(stat => stat.isFile(), () => false) && await fs.access(file, fs.constants.X_OK).then(() => true, () => false);
    if (isHook) return name;
  }
  return null;
}

/**
 * The commit hook a commit would bring into a checkout, or null.
 * @param {string} dir
 * @param {string} commit
 * @returns {Promise<string|null>}
 */
export async function hookOfCommit(dir, commit) {
  let { setting, folder } = await ownHooks(dir);
  let inside = folder && path.relative(await fs.realpath(dir), folder);
  if (!inside || inside.startsWith('..')) return setting;
  let held = await heldAt(dir, commit, COMMIT_HOOKS.map(name => path.join(inside, name)));
  let file = [...held.keys()].find(name => held.get(name) !== ABSENT && !held.get(name).startsWith('100644'));
  return file ? path.basename(file) : null;
}

/**
 * @typedef {{ path: string, cardId: string }} HeldPath
 *
 * Remembers the held files of the cards that do not run.
 * @param {string} dir
 * @param {HeldPath[]} claims
 * @param {(cardId: string) => boolean} isRunning
 * @returns {Promise<() => Promise<HeldPath[]>>} the files that changed since. It never throws: the commit has landed by then
 */
export async function watchHeldFiles(dir, claims, isRunning) {
  let watched = claims.filter(claim => !isRunning(claim.cardId));
  let before = await heldNow(dir, watched.map(claim => claim.path));
  return async () => {
    let changed = [];
    try {
      let after = await heldNow(dir, [...before.keys()]);
      for (let claim of watched) if (after.get(claim.path) !== before.get(claim.path) && !isRunning(claim.cardId)) changed.push(claim);
    } catch (error) {
      console.error(`[shared-copy] the held files in ${dir} could not all be compared after a commit: ${error.message}`);
    }
    return changed;
  };
}
