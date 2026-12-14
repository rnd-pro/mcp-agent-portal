// Durable activation records and pre-activation snapshots. An activation record is written (fsync, atomic
// rename) before anything stops, and every phase is appended to its history, so the one-shot activator, the
// next generation and a person reading it after a crash all see the same handover: requested, draining,
// drained, stopping, starting, health, then committed, or rolling_back and rolled_back (or failed).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { continuityDir } from './generation.js';

export const TERMINAL_PHASES = new Set([
  'committed',
  'rolled_back',
  'failed',
  'cancelled',
]);

/**
 * @typedef {object} ReleaseRef
 * @property {string|null} commit
 * @property {string} releaseDir
 */

/**
 * @typedef {object} ActivationRecord
 * @property {string} id
 * @property {string} phase
 * @property {ReleaseRef} candidate
 * @property {ReleaseRef} previous
 * @property {number} fromGeneration
 * @property {{pid: number, startedAt: number, name: string}|null} fromProcess the backend to stop
 * @property {string} snapshotId
 * @property {string|null} cardId
 * @property {number|null} cardVersion
 * @property {string|null} commandId
 * @property {string|null} actor
 * @property {number} port
 * @property {string} projectRoot
 * @property {number} healthTimeoutMs
 * @property {Array<{phase: string, at: number, detail?: object}>} history
 * @property {object} [drain] the drain record counts
 * @property {object} [result] measured times and the generation that owns the state at the end
 */

/**
 * @param {string} stateDir
 * @returns {string}
 */
function activationsDir(stateDir) {
  return path.join(continuityDir(stateDir), 'activations');
}

/**
 * @param {string} stateDir
 * @param {string} id
 * @returns {string}
 */
export function activationFile(stateDir, id) {
  return path.join(activationsDir(stateDir), `${id.replace(/[^a-zA-Z0-9._-]+/g, '_')}.json`);
}

/**
 * Atomic and durable: the record is on disk (file and directory entry) when this returns.
 * @param {string} file
 * @param {unknown} value
 */
function writeDurable(file, value) {
  fs.mkdirSync(path.dirname(file), {
    recursive: true,
  });
  let tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(value, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  let dirFd = fs.openSync(path.dirname(file), 'r');
  try {
    fs.fsyncSync(dirFd);
  } finally {
    fs.closeSync(dirFd);
  }
}

/**
 * @param {string} stateDir
 * @param {string} id
 * @returns {ActivationRecord|null}
 */
export function readActivation(stateDir, id) {
  try {
    return JSON.parse(fs.readFileSync(activationFile(stateDir, id), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * @param {string} stateDir
 * @returns {ActivationRecord[]} newest first
 */
export function listActivations(stateDir) {
  let dir = activationsDir(stateDir);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter(name => name.endsWith('.json'));
  } catch {
    return [];
  }
  return names
    .map(name => readActivation(stateDir, name.slice(0, -'.json'.length)))
    .filter(Boolean)
    .sort((a, b) => (b.history[0]?.at ?? 0) - (a.history[0]?.at ?? 0));
}

/**
 * @param {string} stateDir
 * @param {Omit<ActivationRecord, 'phase'|'history'>} record
 * @param {number} at
 * @returns {ActivationRecord}
 */
export function createActivation(stateDir, record, at) {
  let file = activationFile(stateDir, record.id);
  if (fs.existsSync(file)) throw new Error(`Activation ${record.id} exists already.`);
  /** @type {ActivationRecord} */
  let created = {
    ...record,
    phase: 'requested',
    history: [
      {
        phase: 'requested',
        at,
      },
    ],
  };
  writeDurable(file, created);
  return created;
}

/**
 * Move an activation to its next phase (appended to its history) with optional fields.
 * @param {string} stateDir
 * @param {string} id
 * @param {string} phase
 * @param {number} at
 * @param {{detail?: object, fields?: Partial<ActivationRecord>}} [extra]
 * @returns {ActivationRecord}
 */
export function advanceActivation(stateDir, id, phase, at, extra = {}) {
  let current = readActivation(stateDir, id);
  if (!current) throw new Error(`Activation ${id} is not recorded.`);
  if (TERMINAL_PHASES.has(current.phase)) throw new Error(`Activation ${id} has ended (${current.phase}).`);
  let next = {
    ...current,
    ...extra.fields,
    phase,
    history: [
      ...current.history,
      {
        phase,
        at,
        ...(extra.detail ? { detail: extra.detail } : {}),
      },
    ],
  };
  writeDurable(activationFile(stateDir, id), next);
  return next;
}

/**
 * The snapshot id an activation is bound to: the generation it replaces, the candidate commit and the card
 * revision that requested it. A change of any of them makes an older preview stale.
 * @param {{generation: number, candidateSha: string, cardVersion: number|null}} input
 * @returns {string}
 */
export function snapshotIdFor({ generation, candidateSha, cardVersion }) {
  return `snap-g${generation}-${String(candidateSha).slice(0, 12)}-v${cardVersion ?? 0}`;
}

/**
 * Copy what a rollback needs to read the state as it was before the activation: the state snapshot and
 * write-ahead log, the tracker journals and the generation record.
 * @param {string} stateDir
 * @param {string} snapshotId
 * @returns {{id: string, dir: string, files: string[], bytes: number}}
 */
export function takeSnapshot(stateDir, snapshotId) {
  let dir = path.join(continuityDir(stateDir), 'snapshots', snapshotId);
  fs.mkdirSync(dir, {
    recursive: true,
  });
  let sources = [
    'agent-portal-state.json',
    'agent-portal.wal',
    path.join('runtime-continuity', 'generation.json'),
  ];
  let trackerDir = path.join(stateDir, 'tracker-queue');
  if (fs.existsSync(trackerDir)) {
    for (let name of fs.readdirSync(trackerDir).filter(item => item.endsWith('.json'))) sources.push(path.join('tracker-queue', name));
  }
  let files = [];
  let bytes = 0;
  for (let relative of sources) {
    let from = path.join(stateDir, relative);
    if (!fs.existsSync(from)) continue;
    let to = path.join(dir, relative);
    fs.mkdirSync(path.dirname(to), {
      recursive: true,
    });
    fs.copyFileSync(from, to);
    files.push(relative);
    bytes += fs.statSync(to).size;
  }
  return {
    id: snapshotId,
    dir,
    files,
    bytes,
  };
}
