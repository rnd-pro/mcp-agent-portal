import crypto from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { knownProjectRoots } from '../server/project-containment.js';
import { checkOutput } from '../workflow-card-outputs.js';
import { cardWorktreeRoot } from '../workflow-worktree.js';
import { allManagedRoots } from '../workspace-lifecycle/exclusion.js';
import { resolveManagedLayout } from '../workspace-lifecycle/layout.js';
import { readScanSettings } from '../workspace-lifecycle/settings.js';

/**
 * The folders a listed file may be in: the artifacts folder of every projects root in the settings, the managed worktrees
 * of the workspace roots, and the card worktrees and kept files below every registered project.
 * @param {{ stateGraph: any, projectRoot: string }} context
 * @returns {string[]}
 */
export function artifactRoots({ stateGraph, projectRoot }) {
  let projectsRoot = stateGraph.getSettings().projectsRoot;
  let workspaceRoots = allManagedRoots(readScanSettings(stateGraph));
  let managed = [
    ...workspaceRoots,
    ...(path.isAbsolute(projectsRoot || '') ? [path.resolve(projectsRoot)] : []),
  ];
  return [
    ...managed.map(root => resolveManagedLayout(root).artifacts),
    ...workspaceRoots.map(root => resolveManagedLayout(root).worktrees),
    ...knownProjectRoots({ stateGraph, projectRoot }).map(cardWorktreeRoot),
  ];
}

/**
 * The root a file is below and its path from there, so that every folder on the way can be checked.
 * @param {import('../../../types/artifacts.d.ts').ArtifactFileSource} file
 * @param {string[]} roots
 * @returns {{ root: string, name: string }|null}
 */
function locate(file, roots) {
  let target = path.resolve(file.dir, file.path);
  let root = roots.find(candidate => target.startsWith(candidate + path.sep));
  return root ? { root, name: path.relative(root, target).split(path.sep).join('/') } : null;
}

/**
 * @param {import('../../../types/artifacts.d.ts').ArtifactFileSource} file
 * @param {string[]} roots
 * @returns {Promise<{ size: number, at: number }|null>} null for a file that is not there
 */
export async function artifactFileFacts(file, roots) {
  let place = locate(file, roots);
  let stat = place && await fs.lstat(path.join(place.root, place.name)).catch(() => null);
  return stat?.isFile() ? { size: stat.size, at: stat.mtimeMs } : null;
}

/**
 * The bytes of a listed file: below an allowed root, through no link, free of secrets and, for a kept file, the ones
 * the audit saw.
 * @param {import('../../../types/artifacts.d.ts').ArtifactFileSource} file
 * @param {string[]} roots
 * @returns {Promise<Buffer|null>}
 */
export async function readArtifactFile(file, roots) {
  let place = locate(file, roots);
  if (!place) return null;
  let { sha256 } = await checkOutput(place.root, place.name);
  if (!sha256 || (file.sha256 && file.sha256 !== sha256)) return null;
  let handle = await fs.open(path.join(place.root, place.name), constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  try {
    let bytes = await handle?.readFile();
    // The file may have been replaced after the check.
    return bytes && crypto.createHash('sha256').update(bytes).digest('hex') === sha256 ? bytes : null;
  } finally {
    await handle?.close();
  }
}
