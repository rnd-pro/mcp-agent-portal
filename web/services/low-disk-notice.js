import { tPortal } from '../common/localization.js';
import { severityForEventType } from './board-notification-source.js';

/**
 * @param {{ freeGb: number }} lowDisk
 * @returns {string}
 */
export function lowDiskText(lowDisk) {
  return tPortal('workflow.lowDisk.text', { free: lowDisk.freeGb });
}

/**
 * Tells once that the disk of the host got low, whichever board shows it first, and again only after it recovered.
 * A page opened during a warning is not notified; the board's banner shows it.
 * @returns {{ observe: (board: Record<string, any>) => object[] }}
 */
export function createLowDiskTracker() {
  let known = true;
  return {
    observe(board) {
      let started = Boolean(board.lowDisk) && !known;
      known = Boolean(board.lowDisk);
      if (!started) return [];
      return [
        {
          id: `low-disk:${board.lowDisk.since}`,
          type: 'task.blocked',
          severity: severityForEventType('task.blocked'),
          message: lowDiskText(board.lowDisk),
          params: {
            title: tPortal('workflow.lowDisk.title'),
          },
        },
      ];
    },
  };
}
