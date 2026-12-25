// The commit hooks of a repository see the whole shared copy. Those that reset files are refused; what any other hook does
// to the held files is undone after the commit.
import fs from 'node:fs/promises';
import path from 'node:path';

import { git } from '../git-command.js';
import { ABSENT, heldNow, saveState, writeFiles } from './copy-files.js';

const HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'reference-transaction'];
// Each hides or resets changes of the whole checkout during a commit: an edit of another card in that moment is lost.
const RESETTING_TOOLS = {
  'lint-staged': /lint-staged/,
  'the pre-commit framework': /pre-commit\.com|pre_commit/,
  lefthook: /lefthook/i,
};
const GIT_OBJECT = /^\d{6} [0-9a-f]+$/;

/**
 * The tool that a commit hook of the repository calls and that resets files, or null. Only the text of the installed hooks
 * and of the husky files is read: a tool behind another script is not found.
 * @param {string} repoRoot
 * @returns {Promise<string|null>}
 */
export async function resettingHook(repoRoot) {
  // plainGit runs without hooks and would name another folder.
  let hooks = await git(['rev-parse', '--path-format=absolute', '--git-path', 'hooks'], repoRoot);
  let folders = [...hooks.ok ? [hooks.stdout.trim()] : [], path.join(repoRoot, '.husky')];
  let texts = await Promise.all(folders.flatMap(folder => HOOKS.map(name => fs.readFile(path.join(folder, name), 'utf8').catch(() => ''))));
  let found = Object.entries(RESETTING_TOOLS).find(([, pattern]) => texts.some(text => pattern.test(text)));
  return found?.[0] ?? null;
}

/**
 * @typedef {{ path: string, cardId: string }} HeldPath
 * @typedef {HeldPath & { restored: boolean }} HookChange
 *
 * @param {string} dir
 * @param {{ claims: HeldPath[], isRunning: (cardId: string) => boolean, source: string, unsaved: string[], now: () => number }} input
 *   `source`: the commit that holds the files as they are now, except the `unsaved` ones
 * @returns {Promise<() => Promise<HookChange[]>>} compares the held files with now and gives them back what they had. A file
 *   of a card that runs is only named: its worker may have made the change
 */
export async function watchHeldFiles(dir, { claims, isRunning, source, unsaved, now }) {
  let owners = new Map(claims.map(claim => [claim.path, claim.cardId]));
  let files = [...owners.keys()];
  let before = await heldNow(dir, files);
  let wasRunning = new Set([...owners.values()].filter(isRunning));
  return async () => {
    let after = await heldNow(dir, files);
    let changed = files.filter(file => after.get(file) !== before.get(file));
    if (!changed.length) return [];
    let restorable = changed.filter(file => {
      let cardId = owners.get(file);
      return !wasRunning.has(cardId) && !isRunning(cardId) && !unsaved.includes(file)
        && (before.get(file) === ABSENT || GIT_OBJECT.test(before.get(file)));
    });
    if (restorable.length) {
      // What the hook wrote is kept as well: it could be the edit of a person.
      await saveState(dir, now());
      await writeFiles(dir, source, new Map(restorable.map(file => [file, before.get(file)])));
    }
    let present = await heldNow(dir, restorable);
    return changed.map(file => ({
      path: file,
      cardId: owners.get(file),
      restored: present.get(file) === before.get(file),
    }));
  };
}
