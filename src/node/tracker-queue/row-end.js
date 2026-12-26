import fs from 'node:fs';
import path from 'node:path';

import { DONE_STAGE, REVIEW_WAIT_STAGE } from './owner-stage.js';
import { sourceKeyOf } from './queue-journal.js';

const ENDED = new Set(['done', 'cancelled']);

/**
 * Whether the owner is through with a task, from what the queue last saw of its row: `over` when it was accepted or
 * cancelled, `open` while a result waits for the review or something new came in, `unknown` when the queue has not seen it.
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
    if (entry.delivery || entry.pending || entry.lateInput || entry.paused || !ENDED.has(entry.state)) return 'open';
    if (entry.state === 'cancelled' || entry.shown?.stage === DONE_STAGE) return 'over';
    return entry.shown?.stage === REVIEW_WAIT_STAGE ? 'open' : 'unknown';
  };
}
