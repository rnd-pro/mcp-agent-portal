// Runtime generations of one Portal installation (one state directory). Every backend that starts on the state
// claims the next generation; the generation file names the current one with its build identity and process.
// A backend of an older generation is fenced: its writes outside the state graph (tracker rows, the tracker
// journal) are refused once a newer generation has claimed the state, so a late write of the old build after
// a handover never lands twice.
import fs from 'node:fs';
import path from 'node:path';

import { withFileLockSync, writeJsonAtomic } from '../ops/file-lock.js';
import { readProcessIdentity } from '../../../packages/agent-pool-mcp/src/operations/process-identity.js';

/**
 * @typedef {object} GenerationRecord
 * @property {number} generation
 * @property {string|null} commit
 * @property {string} version
 * @property {number} stateSchema the state schema this generation reads and writes
 * @property {string} releaseDir
 * @property {{pid: number, startedAt: number, name: string}|null} process the backend process start identity
 * @property {string|null} activationId the activation that started it, if any
 * @property {number} claimedAt
 */

/**
 * @param {string} stateDir
 * @returns {string}
 */
export function continuityDir(stateDir) {
  return path.join(stateDir, 'runtime-continuity');
}

/**
 * @param {string} stateDir
 * @returns {string}
 */
function generationFile(stateDir) {
  return path.join(continuityDir(stateDir), 'generation.json');
}

/**
 * The current generation record, or null before the first claim. A damaged file throws: a fence must not
 * read it as "no newer generation".
 * @param {string} stateDir
 * @returns {GenerationRecord|null}
 */
export function readGeneration(stateDir) {
  let raw;
  try {
    raw = fs.readFileSync(generationFile(stateDir), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let record = JSON.parse(raw);
  if (!Number.isInteger(record?.generation)) throw new Error(`The generation file of ${stateDir} has no generation number.`);
  return record;
}

/**
 * Claim the next generation of the state for this process.
 * @param {object} options
 * @param {string} options.stateDir
 * @param {import('./build-identity.js').BuildIdentity} options.identity
 * @param {number} [options.expected] the generation an activator started this backend as; a claim that would
 *   get another number fails (another backend started in between)
 * @param {string|null} [options.activationId]
 * @param {number} [options.pid]
 * @param {() => number} [options.now]
 * @returns {GenerationRecord}
 */
export function claimGeneration({ stateDir, identity, expected, activationId = null, pid = process.pid, now = Date.now }) {
  let file = generationFile(stateDir);
  fs.mkdirSync(path.dirname(file), {
    recursive: true,
  });
  return withFileLockSync(`${file}.lock`, () => {
    let current = readGeneration(stateDir);
    let generation = (current?.generation ?? 0) + 1;
    if (Number.isInteger(expected) && expected !== generation) {
      throw new Error(`Generation ${expected} was expected, but the state is at generation ${current?.generation ?? 0}.`);
    }
    /** @type {GenerationRecord} */
    let record = {
      generation,
      commit: identity.commit,
      version: identity.version,
      stateSchema: Math.max(identity.stateSchema, current?.stateSchema ?? 0),
      releaseDir: identity.releaseDir,
      process: readProcessIdentity(pid),
      activationId,
      claimedAt: now(),
    };
    writeJsonAtomic(file, record);
    return record;
  });
}

/**
 * Read the process identity again when the process table was unreadable at the claim.
 * @param {string} stateDir
 * @param {GenerationRecord} claimed the generation of this process, without a process identity
 * @param {(pid: number) => GenerationRecord['process']} [read]
 * @returns {GenerationRecord} unchanged when the table is still unreadable or another generation owns the state
 */
export function completeClaim(stateDir, claimed, read = readProcessIdentity) {
  let identity = read(process.pid);
  if (!identity) return claimed;
  let file = generationFile(stateDir);
  return withFileLockSync(`${file}.lock`, () => {
    if (readGeneration(stateDir)?.generation !== claimed.generation) return claimed;
    let record = {
      ...claimed,
      process: identity,
    };
    writeJsonAtomic(file, record);
    return record;
  });
}

export class GenerationFencedError extends Error {
  /**
   * @param {number} own
   * @param {number} current
   * @param {string} action
   */
  constructor(own, current, action) {
    super(`Generation ${own} may no longer ${action}: generation ${current} owns the state now.`);
    this.name = 'GenerationFencedError';
    this.code = 'generation_fenced';
    this.own = own;
    this.current = current;
  }
}

/**
 * The fence of one generation. Reads the generation file on every check (a stat and a small read), so a newer
 * claim takes effect at once; an unreadable file fences too.
 * @param {{stateDir: string, generation: number}} options
 */
export function createGenerationFence({ stateDir, generation }) {
  function current() {
    try {
      return readGeneration(stateDir)?.generation ?? generation;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }
  return {
    generation,
    current,
    isCurrent() {
      return current() <= generation;
    },
    /**
     * @param {string} action what the caller is about to do, for the refusal
     */
    assertCurrent(action) {
      let now = current();
      if (now > generation) throw new GenerationFencedError(generation, now, action);
    },
  };
}
