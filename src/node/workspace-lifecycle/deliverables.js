import path from 'node:path';

import { prepareManagedLayout } from './managed-folders.js';
import { resolveManagedLayout } from './layout.js';
import { readScanSettings } from './settings.js';

/**
 * @typedef {object} DeliverablesFolder where audited result files are kept
 * @property {string} base the folder below which no link is followed
 * @property {string} dir the first choice for the files of one card
 */

/**
 * The projects root whose managed folder takes the results of a repository: the configured workspace root that contains
 * it, else the first one, else the projects root of the Portal.
 * @param {{ getSettings: () => { projectsRoot?: string|null, workspaceLifecycle?: unknown } }} stateGraph
 * @param {string} repoRoot
 * @returns {string|null} null when the settings name no root
 */
export function deliverablesRoot(stateGraph, repoRoot) {
  let { roots } = readScanSettings(stateGraph);
  let repo = path.resolve(repoRoot);
  let containing = roots.filter(root => repo.startsWith(root + path.sep)).sort((a, b) => b.length - a.length)[0];
  let { projectsRoot } = stateGraph.getSettings();
  return containing ?? roots[0] ?? (path.isAbsolute(projectsRoot || '') ? path.resolve(projectsRoot) : null);
}

/**
 * @param {string} projectsRoot
 * @param {string} project a folder name
 * @param {string} card a folder name
 * @returns {DeliverablesFolder}
 */
export function deliverablesFolder(projectsRoot, project, card) {
  let { artifacts } = resolveManagedLayout(projectsRoot);
  return {
    base: artifacts,
    dir: path.join(artifacts, project, card),
  };
}

/**
 * Creates the managed folder and hides it from a Git repository at the projects root.
 * @param {string} projectsRoot
 * @returns {Promise<void>}
 */
export async function prepareDeliverables(projectsRoot) {
  await prepareManagedLayout(projectsRoot);
}
