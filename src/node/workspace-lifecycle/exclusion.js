import fs from 'node:fs';
import path from 'node:path';

import { MANAGED_DIR_NAME, REPOSITORY_COPIES_DIR_NAME, resolveManagedLayout } from './layout.js';

function realPath(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return target;
  }
}

/**
 * Every root that hosts a managed folder: the configured roots and the roots of all overrides.
 *
 * @param {{ roots: string[], overrides: { root: string }[] }} settings
 * @returns {string[]}
 */
export function allManagedRoots(settings) {
  let roots = [...settings.roots, ...settings.overrides.map(override => override.root)];
  return [...new Set(roots.map(root => path.resolve(root)))];
}

/**
 * The single predicate that project discovery, Project Graph auto-indexing and recursive watchers share:
 * a path inside a managed folder (default, override, or any folder named like one) is never a project, nor is a card
 * copy that a repository without a managed folder holds, nor a link that leads into one of them. The letter case does not
 * count: a file system may ignore it.
 *
 * @param {string} target
 * @param {{ roots: string[], overrides: { root: string }[] }} settings
 * @returns {boolean}
 */
export function isExcludedFromScanning(target, settings) {
  let resolved = path.resolve(target);
  let segments = [resolved, realPath(resolved)].flatMap(item => item.toLowerCase().split(path.sep));
  if (segments.includes(MANAGED_DIR_NAME) || segments.includes(REPOSITORY_COPIES_DIR_NAME)) return true;
  return allManagedRoots(settings).some(root => {
    let managed = resolveManagedLayout(root).root;
    return resolved === managed || resolved.startsWith(managed + path.sep);
  });
}

/**
 * @param {string[]} targets
 * @param {{ roots: string[], overrides: { root: string }[] }} settings
 * @returns {string[]}
 */
export function withoutManagedPaths(targets, settings) {
  return targets.filter(target => !isExcludedFromScanning(target, settings));
}

/**
 * @param {string} target
 * @param {{ roots: string[], overrides: { root: string }[] }} settings
 * @param {string} action
 * @returns {void}
 */
export function assertNotManagedPath(target, settings, action) {
  if (isExcludedFromScanning(target, settings)) {
    throw new Error(`Cannot ${action} "${target}": it is inside a managed agent-workspaces folder, which is not a project`);
  }
}
