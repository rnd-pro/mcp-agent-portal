// Large tool results and full run reports of a card, as files in the managed artifacts. They are kept beside the folder of
// the card's delivered files, which is opened as a whole to every card of the task.
import crypto from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { searchableText, secretHit } from '../preview-publication/preview-content.js';
import { STORED_FILE_MEGABYTES } from '../too-large.js';
import { prepareDeliverables } from './deliverables.js';

// No card folder can end like this: `+` is not a character of a folder name made from a card id.
const SUFFIX = '+results';
export const RESULT_KINDS = Object.freeze({
  TOOLS: 'tools',
  REPORTS: 'reports',
});
const STORE_TIMEOUT_MS = 10_000;
const PIECE_BYTES = 256 * 1024;
const OVERLAP = 16 * 1024;
const ESCAPE = /\\(?:u([0-9a-f]{4})|([^]))/gi;
const ESCAPED = Object.freeze({
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
});
const ESCAPE_LEVELS = 3;
// Base64 in one line, in lines, or URL-safe.
const BASE64_RUN = /[\w+/-]+(?:\r?\n[\w+/-]+)*/g;
const BASE64_LENGTH = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const KEPT_DAYS = 30;
const FAILURES = Object.freeze({
  ENOSPC: 'the disk is full',
  EDQUOT: 'the disk is full',
  ENOENT: 'the folder does not exist',
  EACCES: 'the folder cannot be written',
  EPERM: 'the folder cannot be written',
  EROFS: 'the folder cannot be written',
});

/**
 * When the card of a results folder was closed or deleted; null while it is open or held, or its state cannot be read.
 * @typedef {(folderName: string) => number|null} FinishedAt
 */

/**
 * @typedef {object} ResultsFolder
 * @property {string} base the folder below which no link is followed
 * @property {string} dir
 * @property {string|null} projectsRoot the root whose managed folder holds `base`
 * @property {FinishedAt|null} finishedAt without it no tool result is ever removed
 */

/**
 * @typedef {object} StoredFile
 * @property {string} path
 * @property {number} bytes
 * @property {string} type
 * @property {string} sha256
 */

/** @type {Map<string, number>} when a project's old tool results were last removed */
let pruned = new Map();

/** Why a result was not stored; its message is written for the agent. */
export class NotStored extends Error {
  /**
   * @param {string} message
   * @param {{tooLarge?: boolean}} [options]
   */
  constructor(message, { tooLarge = false } = {}) {
    super(message);
    this.tooLarge = tooLarge;
  }
}

/**
 * @param {string} card the name of the card's folder
 * @returns {string}
 */
export function resultsFolderName(card) {
  return `${card}${SUFFIX}`;
}

/**
 * @param {import('./deliverables.js').DeliverablesFolder} outputs the folder of the card's delivered files
 * @param {string|null} projectsRoot
 * @param {FinishedAt|null} [finishedAt]
 * @returns {ResultsFolder}
 */
export function resultsFolder(outputs, projectsRoot, finishedAt = null) {
  return {
    base: outputs.base,
    dir: resultsFolderName(outputs.dir),
    projectsRoot,
    finishedAt,
  };
}

function sha256Of(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function unescaped(text) {
  return text.replace(ESCAPE, (all, code, letter) => (code ? String.fromCharCode(parseInt(code, 16)) : ESCAPED[letter] ?? letter)).replaceAll('\0', '');
}

// What the long base64 runs of a text decode to. A piece can begin inside a run, and an ordinary line can stand before
// its first one, so each place where its groups of four may begin is tried.
function decodedRuns(text) {
  return [...text.matchAll(BASE64_RUN)].filter(([run]) => run.length >= BASE64_LENGTH).flatMap(({ 0: run, index }) => {
    let offsets = new Set(index ? [0] : [0, 1, 2, 3]);
    let length = 0;
    let lines = run.split(/\r?\n/);
    for (let line of lines) {
      offsets.add(length % 4);
      length += line.length;
    }
    let joined = lines.join('');
    return [...offsets].map(offset => searchableText(Buffer.from(joined.slice(offset), 'base64')));
  });
}

// The text as it stands and with the escapes of JSON resolved, also of JSON inside a JSON string: the `n` of an escaped
// line break would hide the start of a token behind it. The base64 in it is decoded and searched in the same way.
function secretInText(text, isDecoded = false) {
  for (let level = 0; level <= ESCAPE_LEVELS; level++) {
    let hit = secretHit(text);
    if (!hit && !isDecoded) {
      for (let decoded of decodedRuns(text)) hit ??= secretInText(decoded, true);
    }
    if (hit || !text.includes('\\')) return hit;
    text = unescaped(text);
  }
  return null;
}

// Searched in pieces with a pause between them, so that a large file does not block the Portal.
async function secretIn(bytes) {
  for (let start = 0; start < bytes.length; start += PIECE_BYTES) {
    let hit = secretInText(searchableText(bytes.subarray(Math.max(0, start - OVERLAP), start + PIECE_BYTES)));
    if (hit) return hit;
    await new Promise(resolve => setImmediate(resolve));
  }
  return null;
}

// Makes the folders one by one from `base` down, so that no link on the way leads the file elsewhere. Those of the card
// are its owner's alone.
async function openFolder({ base, projectsRoot, dir: cardDir }, dir) {
  if (projectsRoot) await prepareDeliverables(projectsRoot);
  else await fs.mkdir(base, { recursive: true });
  let current = base;
  for (let part of ['', ...path.relative(base, dir).split(path.sep)]) {
    current = path.join(current, part);
    await fs.mkdir(current, current.length < cardDir.length ? {} : {
      mode: 0o700,
    }).catch((error) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!(await fs.lstat(current)).isDirectory()) throw new NotStored('its folder is a link or a file');
  }
}

async function holds(target, sha256) {
  let file = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (!file) return false;
  try {
    return (await file.stat()).isFile() && sha256Of(await file.readFile()) === sha256;
  } finally {
    await file.close();
  }
}

async function writeWhole(target, bytes) {
  let partial = path.join(path.dirname(target), `.partial-${crypto.randomUUID()}`);
  try {
    await fs.writeFile(partial, bytes, {
      flag: 'wx',
      mode: 0o600,
    });
    await fs.rename(partial, target);
  } finally {
    await fs.rm(partial, { force: true });
  }
}

// Every folder from `base` down to `dir` is a folder itself and lies where it did when the cleanup began.
async function assertOwnFolders(base, realBase, dir) {
  let steps = path.relative(base, dir).split(path.sep);
  for (let count = 0; count <= steps.length; count++) {
    let current = path.join(base, ...steps.slice(0, count));
    if (!(await fs.lstat(current)).isDirectory()) throw new Error(`${current} is a link or a file`);
  }
  let real = await fs.realpath(dir);
  if (real !== path.join(realBase, ...steps)) throw new Error(`it leads to ${real}`);
}

/**
 * Remove the tool results of cards that were finished 30 days ago. A card that is open or held, or whose state cannot be
 * read, keeps them.
 * @param {ResultsFolder} folder of any card; all cards beside it are looked at
 * @param {number} [now]
 * @returns {Promise<void>}
 */
export async function pruneToolResults({ base, dir, finishedAt }, now = Date.now()) {
  if (!finishedAt) return;
  let project = path.dirname(dir);
  let realBase = await fs.realpath(base);
  for (let card of await fs.readdir(project, { withFileTypes: true })) {
    if (!card.isDirectory() || !card.name.endsWith(SUFFIX)) continue;
    let folder = path.join(project, card.name, RESULT_KINDS.TOOLS);
    try {
      let at = finishedAt(card.name);
      if (!Number.isFinite(at) || at <= 0 || now - at <= KEPT_DAYS * DAY_MS) continue;
      await assertOwnFolders(base, realBase, folder);
      await fs.rm(folder, { recursive: true });
    } catch (error) {
      if (error.code !== 'ENOENT') console.error(`[stored-results] ${folder} is kept: ${error.message}`);
    }
  }
}

function pruneSometimes(folder) {
  let project = path.dirname(folder.dir);
  let now = Date.now();
  if (!folder.finishedAt || now - (pruned.get(project) ?? 0) < DAY_MS) return;
  pruned.set(project, now);
  pruneToolResults(folder, now).catch(error => console.error(`[stored-results] cleanup of ${project} failed: ${error.message}`));
}

async function assertStorable(bytes) {
  if (bytes.length > STORED_FILE_MEGABYTES * 1024 * 1024) {
    throw new NotStored(`it is larger than ${STORED_FILE_MEGABYTES} MB`, { tooLarge: true });
  }
  let secret = await secretIn(bytes);
  if (secret) throw new NotStored(`it contains a secret (${secret})`);
}

async function write(folder, { kind, name, type, bytes }) {
  let dir = path.join(folder.dir, kind);
  let sha256 = sha256Of(bytes);
  let target = path.join(dir, name(sha256.slice(0, 12)));
  if (path.dirname(target) !== dir) throw new NotStored('its name is not a file name');
  await openFolder(folder, dir);
  if (await holds(target, sha256)) {
    let now = new Date();
    await fs.utimes(target, now, now);
  } else {
    await writeWhole(target, bytes);
  }
  if (kind === RESULT_KINDS.TOOLS) pruneSometimes(folder);
  return {
    path: target,
    bytes: bytes.length,
    type,
    sha256,
  };
}

/**
 * Store one result. The file has its name only when it is complete.
 * @param {ResultsFolder} folder
 * @param {object} result
 * @param {'tools'|'reports'} result.kind
 * @param {(hash: string) => string} result.name the file name, from the start of the content's SHA-256
 * @param {string} result.type media type
 * @param {Buffer} result.bytes
 * @param {number} [timeoutMs]
 * @returns {Promise<StoredFile>} rejects with `NotStored`
 */
export async function storeResult(folder, result, timeoutMs = STORE_TIMEOUT_MS) {
  // The search in a large file takes seconds; the time limit is for the file system.
  await assertStorable(result.bytes);
  let timer;
  let late = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new NotStored('its file system does not answer')), timeoutMs);
  });
  try {
    return await Promise.race([write(folder, result), late]);
  } catch (error) {
    if (error instanceof NotStored) throw error;
    throw new NotStored(FAILURES[error.code] ?? `it could not be written (${error.code ?? error.message})`);
  } finally {
    clearTimeout(timer);
  }
}
