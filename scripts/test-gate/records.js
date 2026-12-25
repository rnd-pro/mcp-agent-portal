// Records of gate runs, shared by all worktrees of a repository: one folder per run in the Git folder, with the record
// and the full logs. A record holds no environment and no test output, only counts and names.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { git } from './content.js';

const RECORD_FILE = 'record.json';
const KEPT_RUNS = 50;
const RUN_ID = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/;

/**
 * @typedef {object} SuiteRecord
 * @property {string} name
 * @property {boolean} passed
 * @property {number|null} exitCode
 * @property {{pass: number, fail: number, skip: number, todo: number}|null} counts null when no test was run or the run was cut off
 * @property {string[]} skippedSuites
 * @property {string[]} failures
 * @property {string|null} problem why it did not pass although no test failed
 * @property {string} startedAt
 * @property {string} endedAt
 * @property {string} log file name beside the record
 */

/**
 * @typedef {object} RunRecord
 * @property {string} id
 * @property {string} key content key
 * @property {string} operation key of the operation that ran it
 * @property {string} caller token of the call that started it
 * @property {string[]} before the runs that had ended when this one started
 * @property {string} gate
 * @property {string[]} files the given files of the fast gate
 * @property {string} commit
 * @property {string[]} unknown why it cannot be reused; empty when it can
 * @property {'running'|'passed'|'failed'|'timeout'|'interrupted'} outcome
 * @property {number|null} exitCode
 * @property {string} startedAt
 * @property {string|null} endedAt
 * @property {string[]} planned names of all suites of the run
 * @property {SuiteRecord[]} suites
 */

/** Outcomes that say something about the content. */
const CONCLUSIVE = ['passed', 'failed', 'timeout'];

/**
 * @param {RunRecord} record
 * @returns {boolean}
 */
export function isConclusive(record) {
  return CONCLUSIVE.includes(record.outcome) && !record.unknown.length;
}

/**
 * @param {RunRecord} record
 * @returns {boolean}
 */
function isCompletePass(record) {
  return record.outcome === 'passed' && isConclusive(record) && record.planned.length > 0
    && record.planned.every((name) => record.suites.some((suite) => suite.name === name && suite.passed));
}

/**
 * @param {string} root
 * @returns {string}
 */
export function recordsFolder(root) {
  return path.join(path.resolve(root, git(root, ['rev-parse', '--git-common-dir']).trim()), 'test-gate');
}

/** The runs of one records folder. */
export class GateRecords {
  /** @param {string} folder */
  constructor(folder) {
    this.folder = folder;
  }

  /**
   * @param {string} id
   * @returns {string}
   */
  runFolder(id) {
    return path.join(this.folder, id);
  }

  /** @returns {string[]} oldest first */
  ids() {
    return fs.existsSync(this.folder) ? fs.readdirSync(this.folder).filter((name) => RUN_ID.test(name)).sort() : [];
  }

  /**
   * @param {string} id
   * @returns {RunRecord|null} null for a missing or damaged record
   */
  read(id) {
    try {
      let record = JSON.parse(fs.readFileSync(path.join(this.runFolder(id), RECORD_FILE), 'utf8'));
      return record.id === id && ['suites', 'planned', 'unknown', 'before'].every((name) => Array.isArray(record[name])) ? record : null;
    } catch {
      return null;
    }
  }

  /** @returns {RunRecord[]} oldest first */
  list() {
    return this.ids().map((id) => this.read(id)).filter((record) => record !== null);
  }

  /** @returns {string[]} the runs that do not run any more, also those with a damaged record */
  endedIds() {
    return this.ids().filter((id) => this.read(id)?.outcome !== 'running');
  }

  /**
   * A complete pass that started after every other result of its content, and after every damaged record, had ended.
   * Its own list of them says so, not a clock.
   * @param {string} key
   * @returns {RunRecord|null}
   */
  reusablePass(key) {
    let doubts = this.ids().filter((id) => {
      let record = this.read(id);
      return !record || (record.key === key && isConclusive(record) && !isCompletePass(record));
    });
    return this.list().findLast((record) => record.key === key && isCompletePass(record)
      && doubts.every((id) => record.before.includes(id))) ?? null;
  }

  /** @returns {string} */
  create() {
    let id = `${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
    fs.mkdirSync(this.runFolder(id), {
      recursive: true,
      mode: 0o700,
    });
    this.prune();
    return id;
  }

  /** @param {RunRecord} record */
  write(record) {
    let file = path.join(this.runFolder(record.id), RECORD_FILE);
    let draft = `${file}.${process.pid}`;
    fs.writeFileSync(draft, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(draft, file);
  }

  /** Remove the oldest runs; one that still runs stays. */
  prune() {
    for (let id of this.ids().slice(0, -KEPT_RUNS)) {
      if (this.read(id)?.outcome === 'running' && Date.now() - fs.statSync(this.runFolder(id)).mtimeMs < 24 * 60 * 60_000) continue;
      fs.rmSync(this.runFolder(id), {
        recursive: true,
        force: true,
      });
    }
  }
}
