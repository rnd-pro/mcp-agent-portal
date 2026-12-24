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
/**
 * @typedef {object} FolderCheck
 * @property {{path: string, before: string|null, complete: boolean}[]} folders `before` is null for a folder that could not
 *   be read at the start; `complete` is false when it holds more than the check looks at
 * @property {string[]|null} changed null until the run ended
 * @property {string[]} unchecked folders of an ended run without a statement whether they changed
 */

const HAND_OVER_CALLERS = ['owner_page', 'daemon'];
const FINGERPRINT_ENTRIES = 5000;
// One start or one reconcile pass waits this long for all its folders together.
const CHECK_TIMEOUT_MS = 5000;
// A file system call that never returns keeps a thread of this process, so no new one starts beside this many.
const MAX_HANGING = 2;
const GONE = ['ENOENT', 'ENOTDIR', 'EACCES'];
const LATE = 'ETIMEDOUT';

let hanging = 0;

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
 * File system work that is given up at a deadline.
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} work
 * @param {number} deadline
 * @returns {Promise<{value: T}|{code: string}>}
 */
async function withinTime(work, deadline) {
  let left = deadline - Date.now();
  if (hanging >= MAX_HANGING || left <= 0) return { code: LATE };
  let abort = new AbortController();
  let timer;
  let result = work(abort.signal).then(value => ({ value }), error => ({ code: error.code ?? 'EIO' }));
  let late = new Promise((resolve) => {
    timer = setTimeout(() => {
      hanging += 1;
      result.then(() => {
        hanging -= 1;
      });
      abort.abort();
      resolve({ code: LATE });
    }, left);
  });
  try {
    return await Promise.race([result, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The handed-over folders of a card that still pass the check, and those that no longer do. A folder that does not answer
 * in time is refused before the blocking check of its path.
 * @param {any} metadata the card's
 * @param {string|null} artifacts
 * @param {number} [timeoutMs]
 * @returns {Promise<{paths: string[], refused: string[]}>}
 */
export async function currentHandedFolders(metadata, artifacts, timeoutMs = CHECK_TIMEOUT_MS) {
  let deadline = Date.now() + timeoutMs;
  let paths = [];
  let refused = [];
  let stamped = mayHandOver(metadata?.callerStamps?.readFolders);
  let record = Array.isArray(metadata?.readFolders) ? metadata.readFolders : [];
  for (let dir of record.map(folder => folder?.path).filter(item => typeof item === 'string')) {
    let answers = stamped && 'value' in await withinTime(() => fs.promises.stat(dir), deadline);
    let checked = answers ? handedFolder(dir, artifacts) : null;
    if (checked && 'path' in checked && checked.path === dir) paths.push(dir);
    else refused.push(dir);
  }
  return {
    paths,
    refused,
  };
}

/**
 * Names, sizes and times of what a folder holds, without following links. Contents are not read: a write moves the change
 * time, which a run cannot set.
 * @param {string} dir
 * @param {AbortSignal} signal
 * @returns {Promise<{hash: string, complete: boolean}>} `complete` is false for a folder with more entries than the limit
 */
async function folderFingerprint(dir, signal) {
  let hash = crypto.createHash('sha256');
  let items = [dir];
  let complete = true;
  for (let index = 0; index < items.length; index += 1) {
    signal.throwIfAborted();
    let item = items[index];
    let stat = await fs.promises.lstat(item);
    hash.update(JSON.stringify([path.relative(dir, item), stat.mode, stat.size, stat.ino, stat.mtimeMs, stat.ctimeMs]));
    if (!stat.isDirectory()) continue;
    let names = [];
    for await (let entry of await fs.promises.opendir(item)) {
      signal.throwIfAborted();
      if (items.length + names.length >= FINGERPRINT_ENTRIES) {
        complete = false;
        break;
      }
      names.push(entry.name);
    }
    for (let name of names.sort()) items.push(path.join(item, name));
  }
  return {
    hash: hash.digest('hex').slice(0, 16),
    complete,
  };
}

/**
 * @param {string[]} dirs handed-over folders of a run that starts now
 * @param {number} [timeoutMs]
 * @returns {Promise<FolderCheck|null>}
 */
export async function pinHandedFolders(dirs, timeoutMs = CHECK_TIMEOUT_MS) {
  if (!dirs.length) return null;
  let deadline = Date.now() + timeoutMs;
  let folders = [];
  for (let dir of dirs) {
    let read = await withinTime(signal => folderFingerprint(dir, signal), deadline);
    folders.push({
      path: dir,
      before: 'value' in read ? read.value.hash : null,
      complete: 'value' in read && read.value.complete,
    });
  }
  return {
    folders,
    changed: null,
    unchecked: [],
  };
}

/**
 * @param {FolderCheck['folders'][number]} folder
 * @param {number} deadline
 * @returns {Promise<'changed'|'unchecked'|'same'>}
 */
async function compareFolder(folder, deadline) {
  if (!folder.before) return 'unchecked';
  let read = await withinTime(signal => folderFingerprint(folder.path, signal), deadline);
  if ('code' in read) return GONE.includes(read.code) ? 'changed' : 'unchecked';
  if (read.value.hash !== folder.before) return 'changed';
  return folder.complete && read.value.complete ? 'same' : 'unchecked';
}

/**
 * Compare the handed-over folders of the runs that end now with their pins. The runs themselves are not changed.
 * @param {object[]} runs workflow runs
 * @param {(run: object) => boolean} ending whether the run reaches a terminal status in this pass
 * @param {number} [timeoutMs]
 * @returns {Promise<Map<string, FolderCheck>>} by run id
 */
export async function settleHandedFolders(runs, ending, timeoutMs = CHECK_TIMEOUT_MS) {
  let results = new Map();
  let deadline = Date.now() + timeoutMs;
  for (let run of runs) {
    let check = run.folderCheck;
    if (!check?.folders.length || check.changed || !ending(run)) continue;
    let found = {
      changed: [],
      unchecked: [],
      same: [],
    };
    for (let folder of check.folders) found[await compareFolder(folder, deadline)].push(folder.path);
    results.set(run.id, {
      folders: check.folders,
      changed: found.changed,
      unchecked: found.unchecked,
    });
  }
  return results;
}

/**
 * @param {FolderCheck|undefined} check of an ended run
 * @returns {string} what the card's history says about it
 */
export function folderCheckText(check) {
  return [
    check?.changed?.length ? ` Folders handed over for reading changed during the run: ${check.changed.join(', ')}.` : '',
    check?.unchecked.length ? ` Folders handed over for reading could not be fully checked for changes: ${check.unchecked.join(', ')}.` : '',
  ].join('');
}
