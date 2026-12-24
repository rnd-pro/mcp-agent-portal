// Folders handed over to a card for reading (`metadata.readFolders`): written by the Portal as data, never taken from the
// text of a card. Only a folder inside the managed artifacts of the card's own project is accepted, judged by its real
// path, and only from the caller the service stamped (`callerStamps.readFolders`). It is checked again at every run start
// and passed to the run through `read_dirs`; the run guard refuses file tools that write there or follow a link out of it.
// It cannot recognize every shell command, so a fingerprint of the folder is compared after the run.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { isInside, readDirRefusal } from '../../packages/agent-pool-mcp/src/runner/read-dirs.js';
import { deliverablesRoot } from './workspace-lifecycle/deliverables.js';
import { cardOutputsFolder } from './workflow-worktree.js';

/** @typedef {{path: string, by: string|null, at: number}} HandedFolder */
/** @typedef {{folders: {path: string, before: string}[], changed: string[]|null}} FolderCheck */

const HAND_OVER_CALLERS = ['owner_page', 'daemon'];
const FINGERPRINT_ENTRIES = 5000;

/**
 * @param {{type?: string}|null|undefined} caller
 * @returns {boolean}
 */
export function mayHandOver(caller) {
  return HAND_OVER_CALLERS.includes(caller?.type);
}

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
 * @param {any} metadata the card's
 * @param {string|null} artifacts
 * @returns {{paths: string[], refused: string[]}}
 */
export function currentHandedFolders(metadata, artifacts) {
  let paths = [];
  let refused = [];
  let stamped = mayHandOver(metadata?.callerStamps?.readFolders);
  let record = Array.isArray(metadata?.readFolders) ? metadata.readFolders : [];
  for (let dir of record.map(folder => folder?.path).filter(item => typeof item === 'string')) {
    let checked = stamped ? handedFolder(dir, artifacts) : {
      refusal: 'the Portal has no record of who handed it over',
    };
    if ('path' in checked && checked.path === dir) paths.push(dir);
    else refused.push(dir);
  }
  return {
    paths,
    refused,
  };
}

/**
 * Names, sizes and times of what a folder holds, without following links. Contents are not read: a write moves the change
 * time, which a run cannot set. A folder with more entries is compared by the first ones only.
 * @param {string} dir
 * @returns {Promise<string>} empty when the folder cannot be read
 */
export async function folderFingerprint(dir) {
  let hash = crypto.createHash('sha256');
  let pending = [dir];
  let left = FINGERPRINT_ENTRIES;
  try {
    while (pending.length && left > 0) {
      let item = pending.shift();
      left -= 1;
      let stat = await fs.promises.lstat(item);
      hash.update(JSON.stringify([path.relative(dir, item), stat.mode, stat.size, stat.ino, stat.mtimeMs, stat.ctimeMs]));
      if (stat.isDirectory()) pending.push(...(await fs.promises.readdir(item)).sort().map(name => path.join(item, name)));
    }
  } catch {
    return '';
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * @param {string[]} dirs handed-over folders of a run that starts now
 * @returns {Promise<FolderCheck|null>}
 */
export async function pinHandedFolders(dirs) {
  if (!dirs.length) return null;
  return {
    folders: await Promise.all(dirs.map(async dir => ({
      path: dir,
      before: await folderFingerprint(dir),
    }))),
    changed: null,
  };
}

/**
 * Compare the handed-over folders of the runs that end now with their pins.
 * @param {object[]} runs workflow runs
 * @param {(run: object) => boolean} ending whether the run reaches a terminal status in this pass
 * @returns {Promise<Map<string, FolderCheck>>} by run id
 */
export async function settleHandedFolders(runs, ending) {
  let results = new Map();
  for (let run of runs) {
    let check = run.folderCheck;
    if (!check?.folders.length || check.changed || !ending(run)) continue;
    let changed = [];
    for (let folder of check.folders) {
      if (await folderFingerprint(folder.path) !== folder.before) changed.push(folder.path);
    }
    results.set(run.id, {
      ...check,
      changed,
    });
  }
  return results;
}
