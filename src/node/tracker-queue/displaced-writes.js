// A write that hit another row: its full message with the earlier texts goes to the app log only. The alert and the
// queue status name the row and the columns, because cell texts may be private and too long for a notification.
import fs from 'node:fs';
import path from 'node:path';

import { withFileLockSync, writeJsonAtomic } from '../ops/file-lock.js';

const DISPLACED_WRITES_FILE = 'displaced-writes.json';
const KEPT_ENTRIES = 10;

/** @typedef {{ at: number, taskId: string, rowKey: string, columns: string[] }} DisplacedWrite */

function isEntry(entry) {
  return Number.isFinite(entry?.at) && typeof entry.taskId === 'string' && typeof entry.rowKey === 'string'
    && Array.isArray(entry.columns) && entry.columns.every(name => typeof name === 'string');
}

/**
 * @param {string} stateDir
 * @returns {DisplacedWrite[]} the last ones, oldest first
 */
export function readDisplacedWrites(stateDir) {
  try {
    let entries = JSON.parse(fs.readFileSync(path.join(stateDir, DISPLACED_WRITES_FILE), 'utf8'));
    return Array.isArray(entries) ? entries.filter(isEntry) : [];
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('[tracker-queue] displaced writes cannot be read:', error.message);
    return [];
  }
}

/**
 * Logs a displaced write, keeps its short entry for the queue status and raises the alert.
 * @param {object} write
 * @param {string} write.stateDir
 * @param {string} write.taskId the task the write was meant for
 * @param {import('./row-check.js').DisplacedReport} write.report
 * @param {(alert: import('./tracker-queue.js').TrackerAlert) => void} write.onAlert
 * @param {() => number} write.now
 */
export function reportDisplacedWrite({ stateDir, taskId, report, onAlert, now }) {
  let at = now();
  console.error(`[tracker-queue] write_displaced, task ${taskId}, ${new Date(at).toISOString()}: ${report.message}`);
  let file = path.join(stateDir, DISPLACED_WRITES_FILE);
  try {
    withFileLockSync(`${file}.lock`, () => {
      writeJsonAtomic(file, [
        ...readDisplacedWrites(stateDir),
        ...report.rows.map(row => ({
          at,
          taskId,
          ...row,
        })),
      ].slice(-KEPT_ENTRIES));
    });
  } catch (error) {
    console.error('[tracker-queue] a displaced write is missing in the queue status:', error.message);
  }
  onAlert({
    type: 'tracker',
    reason: 'write_displaced',
    message: report.summary,
    taskId,
  });
}
