import fs from 'node:fs';
import path from 'node:path';

import { withFileLock, writeJsonAtomic } from '../ops/file-lock.js';

/**
 * @typedef {object} TrackerRow
 * @property {string} rowKey position of the row in the source (row number, record id); may change between reads
 * @property {Record<string, string>} fields cell values by field name
 */

/**
 * A task source the tracker queue reads and writes back to. `listRows` must return fresh data on every call
 * (no caching), and `updateRow` must be visible to every reader once it resolves: the claim protocol relies on
 * both. A source that can write conditionally implements `compareAndSet`, and claims then need no settle delay.
 * @typedef {object} TrackerTaskSource
 * @property {string} id stable identifier of this source (used for the local journal and minted task ids)
 * @property {() => Promise<TrackerRow[]>} listRows
 * @property {(rowKey: string, patch: Record<string, string>) => Promise<void>} updateRow
 * @property {(rowKey: string, expected: Record<string, string>, patch: Record<string, string>) => Promise<boolean>} [compareAndSet]
 *   applies `patch` only when every `expected` field still holds that value; resolves whether it did
 */

/** @type {Map<string, (config: object) => TrackerTaskSource>} */
const SOURCE_TYPES = new Map();

/**
 * Make a task source type available to `createTaskSource` (`config.source.type`).
 * @param {string} type
 * @param {(config: object) => TrackerTaskSource} factory
 */
export function registerTaskSourceType(type, factory) {
  SOURCE_TYPES.set(type, factory);
}

/**
 * @param {{ type?: string }} config
 * @returns {TrackerTaskSource}
 */
export function createTaskSource(config = {}) {
  let factory = SOURCE_TYPES.get(config.type ?? '');
  if (!factory) {
    let known = [...SOURCE_TYPES.keys()].join(', ');
    throw new Error(`Unknown tracker task source type "${config.type}". Known types: ${known}.`);
  }
  return factory(config);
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
    async updateRow(rowKey, patch) {
      await withFileLock(lockPath, () => {
        let records = readRecords(filePath);
        let index = recordIndex(records, rowKey);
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
