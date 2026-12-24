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
// A file system call that never returns keeps a thread of this process, so only this many folders are read at a time.
const MAX_READS = 2;
const GONE = ['ENOENT', 'ENOTDIR', 'EACCES'];
const LATE = 'ETIMEDOUT';

/** @type {Set<string>} folders that are read now */
let reading = new Set();
/** @type {Set<string>} folders of `reading` that did not answer in time */
let silent = new Set();
/** @type {Set<() => void>} */
let waiting = new Set();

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

/**
 * The real path of a folder, or null.
 * @param {string} dir
 * @param {AbortSignal} signal
 * @returns {Promise<string|null>}
 */
async function realDirectory(dir, signal) {
  try {
    let real = await fs.promises.realpath(dir);
    signal.throwIfAborted();
    return (await fs.promises.stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/**
 * Work on one folder that is given up at a deadline. It counts from its start, and a folder that does not answer holds one
 * place whatever number of runs asks for it.
 * @template T
 * @param {string} dir
 * @param {(signal: AbortSignal) => Promise<T>} work
 * @param {number} deadline
 * @returns {Promise<{value: T}|{code: string}>}
 */
async function withinTime(dir, work, deadline) {
  if (silent.has(dir)) return { code: LATE };
  let abort = new AbortController();
  let { signal } = abort;
  let started = false;
  async function run() {
    while (reading.size >= MAX_READS || reading.has(dir)) {
      await new Promise((resolve) => {
        waiting.add(resolve);
        signal.addEventListener('abort', () => {
          waiting.delete(resolve);
          resolve();
        }, {
          once: true,
        });
      });
      signal.throwIfAborted();
    }
    started = true;
    reading.add(dir);
    try {
      return await work(signal);
    } finally {
      reading.delete(dir);
      silent.delete(dir);
      let next = [...waiting];
      waiting.clear();
      for (let wake of next) wake();
    }
  }
  let timer;
  let late = new Promise((resolve) => {
    timer = setTimeout(() => {
      if (started) silent.add(dir);
      abort.abort();
      resolve({ code: LATE });
    }, Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([run().then(value => ({ value }), error => ({ code: error.code ?? 'EIO' })), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {unknown} dir
 * @param {string|null} artifacts the managed artifacts folder of the card's project
 * @param {number} deadline
 * @returns {Promise<{path: string}|{refusal: string}>} the real path of the folder, or why it is refused
 */
async function handedFolder(dir, artifacts, deadline) {
  let refusal = readDirRefusal(dir);
  if (refusal) return { refusal };
  if (!artifacts) return { refusal: 'the project has no managed artifacts folder' };
  let folder = path.resolve(String(dir));
  let outside = { refusal: 'it is not inside the managed artifacts of the card\'s project' };
  let checked = await withinTime(folder, async (signal) => {
    let root = await realDirectory(artifacts, signal);
    if (!root) return { refusal: 'the project has no managed artifacts folder' };
    // The path is judged by its text first: nothing outside the artifacts is opened.
    if (![artifacts, root].some(base => folder !== base && isInside(base, folder))) return outside;
    let real = await realDirectory(folder, signal);
    if (!real) return { refusal: 'it is not an existing folder' };
    if (real === root || !isInside(root, real)) return outside;
    return readDirRefusal(real) ? { refusal: readDirRefusal(real) } : { path: real };
  }, deadline);
  return 'value' in checked ? checked.value : { refusal: 'its file system does not answer' };
}

/**
 * The real paths of folders to hand over. One refused folder refuses the whole call.
 * @param {unknown} dirs
 * @param {string|null} artifacts
 * @param {number} [timeoutMs]
 * @returns {Promise<string[]>}
 */
export async function checkedFolders(dirs, artifacts, timeoutMs = CHECK_TIMEOUT_MS) {
  if (!Array.isArray(dirs)) throw new Error('readFolders must be a list of absolute folder paths.');
  let deadline = Date.now() + timeoutMs;
  let folders = await Promise.all(dirs.map(async (dir) => {
    let checked = await handedFolder(dir, artifacts, deadline);
    if ('refusal' in checked) throw new Error(`readFolders refuses "${dir}": ${checked.refusal}. Nothing was saved.`);
    return checked.path;
  }));
  return [...new Set(folders)];
}

/**
 * The handed-over folders of a card that still pass the check, and those that no longer do.
 * @param {any} metadata the card's
 * @param {string|null} artifacts
 * @param {number} [timeoutMs]
 * @returns {Promise<{paths: string[], refused: string[]}>}
 */
export async function currentHandedFolders(metadata, artifacts, timeoutMs = CHECK_TIMEOUT_MS) {
  let deadline = Date.now() + timeoutMs;
  let stamped = mayHandOver(metadata?.callerStamps?.readFolders);
  let record = Array.isArray(metadata?.readFolders) ? metadata.readFolders : [];
  let dirs = record.map(folder => folder?.path).filter(item => typeof item === 'string');
  let usable = await Promise.all(dirs.map(async (dir) => {
    let checked = stamped ? await handedFolder(dir, artifacts, deadline) : null;
    return Boolean(checked && 'path' in checked && checked.path === dir);
  }));
  return {
    paths: dirs.filter((dir, index) => usable[index]),
    refused: dirs.filter((dir, index) => !usable[index]),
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
  let folders = await Promise.all(dirs.map(async (dir) => {
    let read = await withinTime(dir, signal => folderFingerprint(dir, signal), deadline);
    return {
      path: dir,
      before: 'value' in read ? read.value.hash : null,
      complete: 'value' in read && read.value.complete,
    };
  }));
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
  let read = await withinTime(folder.path, signal => folderFingerprint(folder.path, signal), deadline);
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
  let deadline = Date.now() + timeoutMs;
  let settled = await Promise.all(runs
    .filter(run => run.folderCheck?.folders.length && !run.folderCheck.changed && ending(run))
    .map(async ({ id, folderCheck: { folders } }) => {
      let states = await Promise.all(folders.map(folder => compareFolder(folder, deadline)));
      let pathsOf = state => folders.filter((folder, index) => states[index] === state).map(folder => folder.path);
      return [id, {
        folders,
        changed: pathsOf('changed'),
        unchecked: pathsOf('unchecked'),
      }];
    }));
  return new Map(settled);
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
