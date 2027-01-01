import fs from 'node:fs';
import path from 'node:path';

import { sourceKeyOf } from './queue-journal.js';

export const ENDED = new Set(['done', 'cancelled']);

/**
 * Whether the owner is through with a task, from what the queue last saw of its row: `over` while the status there accepts
 * or cancels it, `open` with any other status or when something new came in, `unknown` when the queue has not seen it.
 *
 * @param {string} stateDir the folder of the journals
 * @returns {(tracker: {sourceId?: string, taskId?: string}) => 'over'|'open'|'unknown'}
 */
export function createRowEndCheck(stateDir) {
  let journals = new Map();

  function entriesOf(sourceId) {
    let file = path.join(stateDir, `${sourceKeyOf(sourceId)}.json`);
    let { mtimeMs, size } = fs.statSync(file);
    let known = journals.get(file);
    if (known?.mtimeMs === mtimeMs && known.size === size) return known.entries;
    let entries = JSON.parse(fs.readFileSync(file, 'utf8')).tasks ?? {};
    journals.set(file, {
      mtimeMs,
      size,
      entries,
    });
    return entries;
  }

  return ({ sourceId, taskId }) => {
    let entry;
    try {
      entry = entriesOf(sourceId)[taskId];
    } catch {
      return 'unknown';
    }
    if (!entry) return 'unknown';
    if (entry.delivery || entry.accepted || entry.pending || entry.lateInput || entry.paused || !ENDED.has(entry.state)) return 'open';
    if (typeof entry.rowOver !== 'boolean') return 'unknown';
    return entry.rowOver ? 'over' : 'open';
  };
}
