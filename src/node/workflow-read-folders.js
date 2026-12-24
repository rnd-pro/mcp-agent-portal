// Folders handed over to a card for reading (`metadata.readFolders`): written by the Portal as data, never taken from the
// text of a card. Only a folder inside the managed artifacts of the card's own project is accepted, judged by its real
// path. It is checked again at every run start and passed to the run through `read_dirs`; the run guard keeps the run
// from writing there and from following a link out of it.
import fs from 'node:fs';
import path from 'node:path';

import { isInside, readDirRefusal } from '../../packages/agent-pool-mcp/src/runner/read-dirs.js';
import { deliverablesRoot } from './workspace-lifecycle/deliverables.js';
import { cardOutputsFolder } from './workflow-worktree.js';

/** @typedef {{path: string, by: string|null, at: number}} HandedFolder */

/**
 * @param {import('./state-graph.js').StateGraph} stateGraph
 * @param {string} repoRoot the card's repository
 * @returns {string|null} the managed artifacts folder of its project, null without a configured projects root
 */
export function projectArtifactsFolder(stateGraph, repoRoot) {
  let projectsRoot = deliverablesRoot(stateGraph, repoRoot);
  return projectsRoot ? path.dirname(cardOutputsFolder(repoRoot, 'card', projectsRoot).dir) : null;
}

function realDirectory(dir) {
  try {
    let real = fs.realpathSync.native(dir);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/**
 * @param {unknown} dir
 * @param {string|null} artifacts the managed artifacts folder of the card's project
 * @returns {{path: string}|{refusal: string}} the real path of the folder, or why it is refused
 */
export function handedFolder(dir, artifacts) {
  let refusal = readDirRefusal(dir);
  if (refusal) return { refusal };
  let folder = path.resolve(String(dir));
  let root = artifacts && realDirectory(artifacts);
  if (!root) return { refusal: 'the project has no managed artifacts folder' };
  let real = realDirectory(folder);
  if (!real) return { refusal: 'it is not an existing folder' };
  let inside = [artifacts, root].some(base => folder !== base && isInside(base, folder));
  if (!inside || real === root || !isInside(root, real)) {
    return { refusal: 'it is not inside the managed artifacts of the card\'s project' };
  }
  return readDirRefusal(real) ? { refusal: readDirRefusal(real) } : { path: real };
}

/**
 * The record of a hand-over. One refused folder refuses the whole call.
 * @param {unknown} dirs
 * @param {string|null} artifacts
 * @param {{by: string|null, at: number}} stamp
 * @returns {HandedFolder[]}
 */
export function handedFolderRecord(dirs, artifacts, stamp) {
  if (!Array.isArray(dirs)) throw new Error('readFolders must be a list of absolute folder paths.');
  let folders = dirs.map((dir) => {
    let checked = handedFolder(dir, artifacts);
    if ('refusal' in checked) throw new Error(`readFolders refuses "${dir}": ${checked.refusal}. Nothing was saved.`);
    return checked.path;
  });
  return [...new Set(folders)].map(folder => ({
    path: folder,
    ...stamp,
  }));
}

/**
 * The handed-over folders of a card that still pass the check, and those that no longer do.
 * @param {HandedFolder[]|undefined} record
 * @param {string|null} artifacts
 * @returns {{paths: string[], refused: string[]}}
 */
export function currentHandedFolders(record, artifacts) {
  let paths = [];
  let refused = [];
  for (let { path: dir } of record ?? []) {
    let checked = handedFolder(dir, artifacts);
    if ('path' in checked && checked.path === dir) paths.push(dir);
    else refused.push(dir);
  }
  return {
    paths,
    refused,
  };
}
