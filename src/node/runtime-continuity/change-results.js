// The end of a restart or an update: the row of MAIN's right gets its result, and MAIN gets one signal.
import fs from 'node:fs';
import path from 'node:path';

import { settleRight } from '../main-rights/right-record.js';
import { appliedChanges } from '../main-rights/started-change.js';
import {
  signalDesktopHandover, signalManagedRestart, signalStalledChange, signalSupervisorFailure,
} from '../orchestration/runtime-signals.js';
import { helperLockHolder } from './desktop-helper-lock.js';
import { readHandover } from './desktop-recovery.js';
import { PHASE_LIMITS_MS, readPublication } from './development-publication.js';
import { continuityDir } from './generation.js';
import { DRAIN_DEADLINE_MS, readManagedRestart, RESTART_LIMITS_MS } from './managed-restart.js';

// A record is silent this long past the limit of its phase before the change counts as stalled, as long as a running
// task may be silent.
const SILENCE_MS = 10 * 60_000;
// Rechecks in a row, about two minutes. After a sleep of the computer or a start of the app every time limit is over, and
// the code that continues or ends the change acts first.
const OVERDUE_RECHECKS = 24;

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
 * Where an applied change without a result stands, by its own records, or null while something proves that it goes on or
 * its result can be reported.
 * @param {string} stateDir
 * @param {{id: string, at: string}} right the open history entry
 * @param {import('./generation.js').GenerationRecord} claimed
 * @returns {{phase: string, since: number, limitMs: number, detail: string}|null}
 */
function openChange(stateDir, right, claimed) {
  let restart = readManagedRestart(stateDir);
  if (restart?.id === right.id) {
    return Object.hasOwn(SUCCESS, restart.phase) ? null : {
      phase: restart.phase,
      since: restart.updatedAt,
      limitMs: RESTART_LIMITS_MS[restart.phase] ?? 0,
      detail: `Backend process ${restart.backend?.pid ?? 'unknown'} was to be replaced; generation ${claimed.generation} runs now, it was ${restart.fromGeneration}.`,
    };
  }
  let handover = readHandover(stateDir);
  if (handover?.id === right.id) {
    let ended = Object.hasOwn(SUCCESS, handover.phase);
    if (ended && handoverApplies(handover, claimed)) return null;
    let holder = ended || !handover.workDir ? null : helperLockHolder(handover.workDir);
    if (holder?.state === 'running') return null;
    return {
      phase: handover.phase,
      since: handover.updatedAt ?? Date.parse(right.at),
      limitMs: DRAIN_DEADLINE_MS + (handover.healthTimeoutMs ?? 0),
      detail: ended ? `The running backend (commit ${claimed.commit}, generation ${claimed.generation}) is not the one this end left in place.`
        : `No update helper is proven to run${holder ? `: ${holder.text}` : ''}.`,
    };
  }
  let publication = readPublication(stateDir);
  if (publication?.id === right.id) {
    return publication.phase === 'failed' ? null : {
      phase: publication.phase,
      since: publication.phaseAt,
      limitMs: PHASE_LIMITS_MS[publication.phase] ?? 0,
      detail: publication.phase === 'handed_over' ? 'No record of its handover exists.' : 'The publication did not go on.',
    };
  }
  return {
    phase: 'unknown',
    since: Date.parse(right.at),
    limitMs: DRAIN_DEADLINE_MS,
    detail: 'No record of the operation exists.',
  };
}

/**
 * @param {object} options
 * @param {string} options.stateDir
 * @param {object} options.stateGraph
 * @param {() => import('./generation.js').GenerationRecord} options.claimed
 * @param {() => void} options.wake starts MAIN's turn when it can run
 * @param {() => number} [options.now]
 */
export function createChangeResults({ stateDir, stateGraph, claimed, wake, now = Date.now }) {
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

  /** The changes past their time at the last recheck, with the number of rechecks in a row. */
  let overdue = new Map();

  /** Nothing is repeated or ended here: MAIN hears once that a change it started gave no result in its time. */
  function reportStalled() {
    let before = overdue;
    overdue = new Map();
    for (let right of appliedChanges(stateGraph).filter(record => record.pending)) {
      let change;
      try {
        change = openChange(stateDir, right, claimed());
      } catch (error) {
        change = {
          phase: 'unknown',
          since: Date.parse(right.at),
          limitMs: DRAIN_DEADLINE_MS,
          detail: `Its record cannot be read (${error.code ?? error.name}).`,
        };
      }
      if (!change) continue;
      let since = Number.isFinite(change.since) ? change.since : Date.parse(right.at);
      let dueAt = since + change.limitMs;
      if (now() <= dueAt + SILENCE_MS) continue;
      let key = `${right.id}:${change.phase}:${since}`;
      let count = (before.get(key) ?? 0) + 1;
      overdue.set(key, count);
      if (count < OVERDUE_RECHECKS) continue;
      if (signalStalledChange(stateGraph, { ...change, id: right.id, right: right.right, since, dueAt })) wake();
    }
  }

  return {
    /** One periodic check: also of the changes that give no result. */
    recheck() {
      reportStalled();
      this.report();
    },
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
