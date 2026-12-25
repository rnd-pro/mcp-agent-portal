// The end of a restart or an update: the row of MAIN's right gets its result, and MAIN gets one signal.
import fs from 'node:fs';
import path from 'node:path';

import { settleRight } from '../main-rights/right-record.js';
import {
  signalDesktopHandover, signalManagedRestart, signalSupervisorFailure,
} from '../orchestration/runtime-signals.js';
import { readHandover } from './desktop-recovery.js';
import { readPublication } from './development-publication.js';
import { continuityDir } from './generation.js';
import { readManagedRestart } from './managed-restart.js';

const SUCCESS = Object.freeze({
  done: true,
  committed: true,
  cancelled: false,
  failed: false,
  rolled_back: false,
});

/**
 * What became of a change MAIN started: its history entry and its restart, publication and handover records share one id.
 * @param {string} stateDir
 * @param {string} id
 * @returns {{ended: boolean, ok: boolean}|null} null when no record of it exists
 */
export function changeOutcome(stateDir, id) {
  let record = [readManagedRestart(stateDir), readHandover(stateDir)].find(item => item?.id === id);
  if (record) {
    return {
      ended: Object.hasOwn(SUCCESS, record.phase),
      ok: SUCCESS[record.phase] === true,
    };
  }
  let publication = readPublication(stateDir);
  return publication?.id === id ? {
    ended: ['failed', 'handed_over'].includes(publication.phase),
    ok: false,
  } : null;
}

/** @param {string} stateDir @returns {string} the file the desktop app leaves when it gives up on the backend */
export function supervisorFailureFile(stateDir) {
  return path.join(continuityDir(stateDir), 'supervisor-failure.json');
}

/** Whether this backend is the one an ended handover left in place. */
function handoverApplies(record, claimed) {
  // The update never reached the switch, so no generation was given out for it. The version that runs can be another one
  // that a person installed.
  if (record.phase === 'cancelled') return claimed.generation >= record.fromGeneration;
  let commit = record.phase === 'committed' ? record.commit : record.previousCommit;
  if (!commit || claimed.commit !== commit) return false;
  return Number.isSafeInteger(record.generation) && claimed.generation >= record.generation
    && (claimed.generation === record.generation
      ? claimed.activationId === record.id
      : !claimed.activationId || claimed.activationId === record.id);
}

/**
 * @param {object} options
 * @param {string} options.stateDir
 * @param {object} options.stateGraph
 * @param {() => import('./generation.js').GenerationRecord} options.claimed
 * @param {() => void} options.wake starts MAIN's turn when it can run
 */
export function createChangeResults({ stateDir, stateGraph, claimed, wake }) {
  let unreadable = null;
  /** A damaged record keeps its own result back, not the ones of other changes. */
  function lastPublication() {
    try {
      let publication = readPublication(stateDir);
      unreadable = null;
      return publication;
    } catch (error) {
      if (unreadable !== error.message) console.error('[development-publication] record unreadable, see desktop/RECOVERY.md:', error.message);
      unreadable = error.message;
      return null;
    }
  }

  return {
    /** Repeated calls send nothing twice: a signal keeps its id. */
    report() {
      let handover = readHandover(stateDir);
      if (handover?.stateDir === stateDir && Object.hasOwn(SUCCESS, handover.phase) && handoverApplies(handover, claimed())) {
        settleRight(stateGraph, handover.id, SUCCESS[handover.phase]);
        // An owner sees a cancelled update as the answer of the page.
        let wanted = handover.phase !== 'cancelled' || handover.authorization;
        if (wanted && signalDesktopHandover(stateGraph, handover)) wake();
      }
      // An update that ended before its handover, so no record of a handover tells it.
      let publication = lastPublication();
      if (publication?.phase === 'failed') {
        settleRight(stateGraph, publication.id, false);
        if (signalDesktopHandover(stateGraph, { ...publication, phase: 'cancelled' })) wake();
      }
      let restart = readManagedRestart(stateDir);
      if (restart?.authorization && Object.hasOwn(SUCCESS, restart.phase)) {
        settleRight(stateGraph, restart.id, SUCCESS[restart.phase]);
        if (signalManagedRestart(stateGraph, restart)) wake();
      }
    },
    /**
     * Report the failure the desktop app recorded, once a backend is healthy again.
     * @param {() => Promise<{ok: boolean}>} health
     * @returns {Promise<void>}
     */
    async reportSupervisorFailure(health) {
      let file = supervisorFailureFile(stateDir);
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      if (!(await health()).ok) return;
      if (signalSupervisorFailure(stateGraph, JSON.parse(text))) wake();
      fs.rmSync(file, { force: true });
    },
  };
}
