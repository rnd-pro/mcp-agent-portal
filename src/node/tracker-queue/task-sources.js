import fs from 'node:fs';
import path from 'node:path';

import { withFileLock, writeJsonAtomic } from '../ops/file-lock.js';

/**
 * @typedef {object} TrackerRow
 * @property {string} rowKey position of the row in the source (row number, record id); may change between reads
 * @property {Record<string, string>} fields cell values by field name
 */

/**
 * @typedef {object} HistoryRows
 * @property {'read'|'missing'|'unreadable'} state
 * @property {string} name
 * @property {boolean} configured the settings name this tab
 * @property {string[]} columns
 * @property {TrackerRow[]} rows
 */

/**
 * A task source the tracker queue reads and writes back to. `listRows` must return fresh data on every call
 * (no caching), and `updateRow` must be visible to every reader once it resolves: the claim protocol relies on
 * both. A source that can write conditionally implements `compareAndSet`, and claims then need no settle delay.
 *
 * `updateRow`'s `guard` names fields the row must still hold (compared trimmed), so a write never lands on a
 * row that moved or was replaced since it was read; on a mismatch the source throws `RowChangedError` and
 * writes nothing. With `identity` a source that writes by position checks afterwards that the row had not moved in
 * between: it throws `RowDisplacedError` when the write hit another row and `WriteUnconfirmedError` when the check
 * got no answer.
 * @typedef {object} TrackerTaskSource
 * @property {string} id stable identifier of this source (used for the local journal and minted task ids)
 * @property {() => Promise<TrackerRow[]>} listRows
 * @property {() => Promise<{ rows: TrackerRow[], history: HistoryRows }>} [listWithHistory] the rows together with the
 *   finished rows its owner moved to another tab
 * @property {(rowKey: string, patch: Record<string, import('./tracker-rows.js').TrackerCellValue>,
 *   guard?: Record<string, string>, identity?: import('./row-check.js').RowIdentity) => Promise<void>} updateRow
 * @property {TrackerTaskSource['updateRow']} [updateHistoryRow] the same write on the history tab, for the artifacts column only
 * @property {(patch: Record<string, import('./tracker-rows.js').TrackerCellValue>, idField: string, numberField?: string) =>
 *   Promise<{ rowKey: string, created: boolean }>} [appendRow] adds a row below the last one, unless a row already
 *   holds the patch's `idField` value; writes the patched fields only. `numberField` names the numeric Task # column:
 *   the source fills it with the next number across its tabs unless the patch gives one; a sheet without that column gets none
 * @property {{ by: string|null, headerRow: number } & Partial<ReturnType<typeof import('./google-sheets-archive.js').createSheetArchive>>} [archive]
 *   moves one row to the history tab and back; `by` names the installation whose queue does so on its own
 * @property {(rowKey: string, field: string) => Promise<boolean>} [holdsText] whether a cell is empty or holds plain text of its
 *   own, not a formula or a number that a write of its shown text would replace
 * @property {boolean} [nativeValues] `updateRow` takes typed progress and time values and stores them natively;
 *   any other source gets text
 * @property {boolean} [fixedFields] every row lists every field the source can store (a sheet's header);
 *   the queue then refuses to claim when a field it writes is missing
 * @property {(rowKey: string, expected: Record<string, string>, patch: Record<string, string>) => Promise<boolean>} [compareAndSet]
 *   applies `patch` only when every `expected` field still holds that value; resolves whether it did
 * @property {(baseMs: number) => number} [pollDelayMs] wait before the next poll, for a source with a request
 *   budget (the Google Workspace MCP daily quota); `baseMs` otherwise
 */

export class RowChangedError extends Error {
  /**
   * @param {string} rowKey
   * @param {string} field
   */
  constructor(rowKey, field) {
    super(`Tracker row ${rowKey} changed since it was read (${field}); nothing was written.`);
    this.code = 'row_changed';
  }
}

/** The row moved while it was written, so the write hit another row. The report says what that row held before. */
export class RowDisplacedError extends Error {
  /**
   * @param {import('./row-check.js').DisplacedReport} report
   * @param {import('./row-check.js').WriteCheck} check
   */
  constructor(report, check) {
    super(report.summary);
    this.report = report;
    this.code = 'row_changed';
    this.displaced = true;
    this.check = check;
  }
}

/** Google did not answer the write or the check of the row it reached. */
export class WriteUnconfirmedError extends Error {
  /**
   * @param {import('./row-check.js').WriteCheck} check judges the write by a later read of the tab
   * @param {Error} [cause]
   */
  constructor(check, cause) {
    super(`The write to tracker row ${check.rowKey} is not confirmed.`, { cause });
    this.code = 'write_unconfirmed';
    this.check = check;
  }
}

/**
 * Throws `RowChangedError` unless the row holds every guarded value.
 * @param {string} rowKey
 * @param {Record<string, string>} fields
 * @param {Record<string, string>} [guard]
 */
export function assertRowGuard(rowKey, fields, guard = {}) {
  for (let [name, value] of Object.entries(guard)) {
    if (String(fields[name] ?? '').trim() !== String(value ?? '').trim()) throw new RowChangedError(rowKey, name);
  }
}

/**
 * What a source factory may use besides its config: the plugin services (the Google Workspace integration).
 * @typedef {{ services?: { get: (name: string) => any } }} TaskSourceDeps
 */

/** @type {Map<string, (config: object, deps?: TaskSourceDeps) => TrackerTaskSource>} */
const SOURCE_TYPES = new Map();

/**
 * Make a task source type available to `createTaskSource` (`config.source.type`).
 * @param {string} type
 * @param {(config: object, deps?: TaskSourceDeps) => TrackerTaskSource} factory
 */
export function registerTaskSourceType(type, factory) {
  SOURCE_TYPES.set(type, factory);
}

/**
 * @param {{ type?: string }} config
 * @param {TaskSourceDeps} [deps]
 * @returns {TrackerTaskSource}
 */
export function createTaskSource(config = {}, deps = {}) {
  let factory = SOURCE_TYPES.get(config.type ?? '');
  if (!factory) {
    let known = [...SOURCE_TYPES.keys()].join(', ');
    throw new Error(`Unknown tracker task source type "${config.type}". Known types: ${known}.`);
  }
  return factory(config, deps);
}

function readRecords(filePath) {
  if (!fs.existsSync(filePath)) return [];
  let data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  let records = Array.isArray(data) ? data : data?.rows;
  if (!Array.isArray(records)) throw new Error(`Tracker task file ${filePath} must hold an array or { rows: [] }.`);
  return records;
}

function writeRecords(filePath, records) {
  let current = fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : null;
  writeJsonAtomic(filePath, Array.isArray(current) || !current ? records : {
    ...current,
    rows: records,
  });
}

function stringFields(record) {
  let fields = {};
  for (let [name, value] of Object.entries(record ?? {})) {
    fields[name] = value === null || value === undefined ? '' : String(value);
  }
  return fields;
}

function recordIndex(records, rowKey) {
  let index = Number.parseInt(rowKey, 10) - 1;
  if (!Number.isInteger(index) || index < 0 || index >= records.length) {
    throw new Error(`Tracker row ${rowKey} does not exist.`);
  }
  return index;
}

/**
 * A JSON file of task records (an array, or `{ rows: [...] }`); row keys are 1-based positions. Writes are
 * serialized by a lockfile next to the file, so `compareAndSet` is atomic for every process on this machine.
 * @param {{ path: string }} config
 * @returns {TrackerTaskSource}
 */
export function createJsonFileTaskSource(config) {
  if (!config?.path) throw new Error('The json-file tracker task source needs a path.');
  let filePath = path.resolve(config.path);
  let lockPath = `${filePath}.lock`;

  return {
    id: `json-file:${filePath}`,
    async listRows() {
      return readRecords(filePath).map((record, index) => ({
        rowKey: String(index + 1),
        fields: stringFields(record),
      }));
    },
    async updateRow(rowKey, patch, guard) {
      await withFileLock(lockPath, () => {
        let records = readRecords(filePath);
        let index = recordIndex(records, rowKey);
        assertRowGuard(rowKey, stringFields(records[index]), guard);
        records[index] = {
          ...records[index],
          ...patch,
        };
        writeRecords(filePath, records);
      });
    },
    async compareAndSet(rowKey, expected, patch) {
      return withFileLock(lockPath, () => {
        let records = readRecords(filePath);
        let index = recordIndex(records, rowKey);
        let fields = stringFields(records[index]);
        for (let [name, value] of Object.entries(expected)) {
          if ((fields[name] ?? '') !== value) return false;
        }
        records[index] = {
          ...records[index],
          ...patch,
        };
        writeRecords(filePath, records);
        return true;
      });
    },
  };
}

registerTaskSourceType('json-file', createJsonFileTaskSource);
