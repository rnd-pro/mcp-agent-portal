import fs from 'node:fs';

import { writeJsonAtomic } from '../ops/file-lock.js';

/**
 * What this installation knows about a task it claimed. `done` and `failed` entries stay, so a re-published
 * row of a finished task is not run again.
 * @typedef {object} JournalEntry
 * @property {string} taskId
 * @property {string} rowKey
 * @property {string} token claim token on the row
 * @property {'claimed' | 'running' | 'done' | 'failed' | 'released' | 'cancelled'} state released: reassigned to
 *   another worker (claimed afresh if it comes back); cancelled: by the owner
 * @property {string} [sessionId]
 * @property {string} [claimedStatus] the row's status when the claim was won
 * @property {number} [revision] the input revision this worker has applied
 * @property {string} [fingerprint] fingerprint of that revision's input fields
 * @property {Record<string, string>} [inputValues] hash per input field of that revision
 * @property {{ fingerprint: string, firstSeenAt: number }} [pending] an input edit that is still settling
 * @property {string} [lastStatus] the row status at the last poll
 * @property {string} [writtenStatus] the status this queue last wrote (never an event)
 * @property {boolean} [paused] paused by a status event
 * @property {string[]} [handled] logical event keys already delivered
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
