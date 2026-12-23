// Output files of a card that Git does not deliver. The executor names them, the audit run fixes their hashes, and
// the host copies exactly those bytes to the card's evidence folder before the worktree can go.
import crypto from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { HIDDEN, searchableText, secretHit } from './preview-publication/preview-content.js';
import { answerTurns } from './run-answer-turns.js';
import { isSecretPath } from './workflow-commit-policy.js';
import { outsideFences } from './workflow-run-markers.js';

const OUTPUT_LINE = /^[ \t]*OUTPUT_FILE:[ \t]*(\S.*)$/;
// A file is searched for secrets in pieces, so that a long text neither blocks the board nor exhausts a pattern. The
// overlap finds a secret that two pieces share.
const PIECE_BYTES = 256 * 1024;
const OVERLAP = 16 * 1024;
const MAX_MEGABYTES = 64;

/**
 * @typedef {object} OutputFile
 * @property {string} path relative to the worktree
 * @property {string} sha256
 */

/**
 * @typedef {object} PinnedOutputs the outputs as one audit run saw them
 * @property {OutputFile[]} files
 * @property {{path: string, reason: string}[]} refused
 */

/**
 * The files the newest turn that names any lists on its OUTPUT_FILE lines. A line inside a code block is an example.
 * @param {string|null|undefined} text a final answer
 * @returns {string[]}
 */
export function declaredOutputs(text) {
  let declaring = answerTurns(text)
    .map(turn => outsideFences(turn.split(/\r?\n/)).lines.map(line => OUTPUT_LINE.exec(line)?.[1]).filter(Boolean))
    .findLast(names => names.length);
  return [...new Set((declaring ?? []).map(name => name.trim().replace(/^`(.*)`$/, '$1').replace(/^\.\//, '')))];
}

function pathRefusal(name) {
  let parts = name.split('/');
  if (path.isAbsolute(name) || name.includes('\\') || parts.some(part => ['', '.', '..'].includes(part))) {
    return 'is not a plain path inside the worktree';
  }
  if (isSecretPath(name)) return 'has the name of a secret file';
  return HIDDEN.test(name) ? 'is a hidden file or in a hidden folder' : null;
}

// Every step from the root down is checked, so no folder on the way leads elsewhere.
async function fileRefusal(root, name) {
  let current = root;
  let stat = null;
  for (let part of ['', ...name.split('/')]) {
    current = path.join(current, part);
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'is missing' : 'cannot be read';
    }
    if (stat.isSymbolicLink()) return 'is reached through a link';
  }
  if (!stat.isFile()) return 'is not a file';
  return stat.nlink > 1 ? 'is a hard link' : null;
}

/**
 * @param {string} root
 * @param {string} name
 * @returns {Promise<{sha256?: string, reason?: string}>}
 */
async function readOutput(root, name) {
  let reason = pathRefusal(name) ?? await fileRefusal(root, name);
  if (reason) return { reason };
  let file = null;
  try {
    file = await fs.open(path.join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    if ((await file.stat()).size > MAX_MEGABYTES * 1024 * 1024) return { reason: `is larger than ${MAX_MEGABYTES} MB` };
    let digest = crypto.createHash('sha256');
    let tail = '';
    for await (let piece of file.createReadStream({ highWaterMark: PIECE_BYTES })) {
      digest.update(piece);
      let text = tail + searchableText(piece);
      let hit = secretHit(text);
      if (hit) return { reason: `contains a secret (${hit})` };
      tail = text.slice(-OVERLAP);
    }
    return { sha256: digest.digest('hex') };
  } catch {
    return { reason: 'cannot be read' };
  } finally {
    await file?.close().catch(() => {});
  }
}

/**
 * @param {string} root the worktree
 * @param {string[]} names
 * @returns {Promise<PinnedOutputs>}
 */
export async function pinOutputs(root, names) {
  let pinned = {
    files: [],
    refused: [],
  };
  for (let name of names) {
    let { sha256, reason } = await readOutput(root, name);
    if (reason) pinned.refused.push({ path: name, reason });
    else pinned.files.push({ path: name, sha256 });
  }
  return pinned;
}

async function linkOnTheWay(dir, name) {
  return await fileRefusal(dir, name) === 'is reached through a link';
}

/**
 * Copy the declared files with the bytes the audit saw. A file already copied by an earlier pass that then removed
 * the worktree counts as kept.
 * @param {object} input
 * @param {string} input.root the worktree
 * @param {string} input.dir the evidence folder of the card
 * @param {string[]} input.names the declared files
 * @param {PinnedOutputs|null|undefined} input.pinned what the audit that passed saw
 * @param {(paths: string[], hashOf: (path: string) => string) => Promise<{ok: boolean, detail?: string}>} input.copy
 *   copies only bytes with the given hash
 * @returns {Promise<{files: OutputFile[], problem: string|null}>}
 */
export async function keepOutputs({ root, dir, names, pinned, copy }) {
  let files = [];
  let pending = [];
  for (let name of names) {
    let pin = pinned?.files.find(file => file.path === name);
    let refused = pinned?.refused.find(file => file.path === name);
    if (!pin) return { files: [], problem: `output file ${name} ${refused?.reason ?? 'was not part of the audit'}` };
    let source = await readOutput(root, name);
    let copied = source.reason === 'is missing' && (await readOutput(dir, name)).sha256 === pin.sha256;
    if (!copied) {
      if (source.reason) return { files: [], problem: `output file ${name} ${source.reason}` };
      if (source.sha256 !== pin.sha256) return { files: [], problem: `output file ${name} is not the version that passed the audit` };
      if (await linkOnTheWay(dir, name)) return { files: [], problem: `the evidence folder leads ${name} through a link` };
      pending.push(name);
    }
    files.push({ path: name, sha256: pin.sha256 });
  }
  if (pending.length) {
    let result = await copy(pending, name => files.find(file => file.path === name).sha256);
    if (!result.ok) return { files: [], problem: `output files were not copied: ${result.detail}` };
  }
  return { files, problem: null };
}

/**
 * @param {PinnedOutputs|null|undefined} outputs
 * @returns {string[]} lines of the audit task
 */
export function auditOutputLines(outputs) {
  if (!outputs) return [];
  return [
    '- Output files of this card. The host keeps exactly these bytes after a PASS, so read each one and judge it as part of the result:',
    ...outputs.files.map(file => `  - ${file.path} (sha256 ${file.sha256})`),
    ...outputs.refused.map(file => `  - ${file.path}: not accepted, it ${file.reason}. The card cannot deliver it.`),
  ];
}

/**
 * @param {object[]} cards cards whose output files the host kept or refused
 * @returns {string} where a run finds the outputs these cards delivered, and why a card delivered none
 */
export function keptOutputsBlock(cards) {
  if (!cards.length) return '';
  return [
    '\n\nAudited output files of the cards of this task (read only):',
    ...cards.flatMap(({ id, metadata }) => (metadata.outputs?.dir
      ? metadata.outputs.files.map(file => `- ${id}: ${path.join(metadata.outputs.dir, file.path)}`)
      : [`- ${id}: not delivered, ${metadata.worktree.retained.detail}`])),
    '',
  ].join('\n');
}
