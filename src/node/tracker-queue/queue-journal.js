import fs from 'node:fs';

import { writeJsonAtomic } from '../ops/file-lock.js';

/**
 * What this installation knows about a task it claimed. `done` and `failed` entries stay, so a re-published
 * row of a finished task is not run again.
 * @typedef {object} JournalEntry
 * @property {string} taskId
 * @property {string} rowKey
 * @property {string} token claim token on the row
 * @property {'claimed' | 'running' | 'done' | 'failed'} state
 * @property {string} [sessionId]
 * @property {string} [claimedStatus] the row's status when the claim was won
 * @property {string} [reason]
 * @property {string} [reported] the run state last written to the row: 'running' or 'waiting:<kind>:<reason>'
 * @property {string} [note] the waiting note last written to the notification field
 * @property {number} expiresAt claim expiry written to the row
 * @property {number} updatedAt
 */

/**
 * The installation's local record of claimed tasks for one source, kept in a JSON file. Only the holder of the
 * queue's poll lock reads and writes it; call `reload` after taking the lock.
 * @param {string} filePath
 */
export function createQueueJournal(filePath) {
  /** @type {Record<string, JournalEntry>} */
  let entries = {};

  return {
    /** Re-read the file: another process may have held the poll lock since the last read. */
    reload() {
      try {
        entries = JSON.parse(fs.readFileSync(filePath, 'utf8')).tasks ?? {};
      } catch {
        entries = {};
      }
    },
    /**
     * @param {string} taskId
     * @returns {JournalEntry | undefined}
     */
    get(taskId) {
      return entries[taskId];
    },
    /** @returns {JournalEntry[]} */
    active() {
      return Object.values(entries).filter(entry => entry.state === 'claimed' || entry.state === 'running');
    },
    /**
     * @param {JournalEntry} entry
     */
    put(entry) {
      entries[entry.taskId] = entry;
      writeJsonAtomic(filePath, {
        tasks: entries,
      });
    },
    /**
     * Forget a task so a row with its id can be claimed again.
     * @param {string} taskId
     */
    forget(taskId) {
      delete entries[taskId];
      writeJsonAtomic(filePath, {
        tasks: entries,
      });
    },
  };
}
