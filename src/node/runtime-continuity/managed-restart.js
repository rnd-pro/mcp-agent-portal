// One restart of this backend: drain the running work to its checkpoints, then hand the stop and the start to one
// starter. Under the desktop app that is its supervisor, which reads the record this module writes; the backend
// neither exits nor starts anything there. Without the app the backend starts its successor itself. The record tells
// the next backend what it completes, and a restart that does not happen releases its hold.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { supervisorPid } from '../server/desktop-service.js';
import { admissionHold } from './admission-hold.js';
import { writeDurable } from './desktop-recovery.js';
import { continuityDir, readGeneration } from './generation.js';
import { untilRecorded } from './record-retry.js';
import { processState } from './release-launch.js';

export const DRAIN_DEADLINE_MS = 5 * 60_000;
const STOP_DEADLINE_MS = 15_000;
const HEALTH_DEADLINE_MS = 60_000;
const restartDrainId = id => `restart-${id}`;
const TERMINAL_PHASES = new Set([
  'done',
  'cancelled',
  'failed',
]);

/**
 * @typedef {object} RestartRecord
 * @property {string} id
 * @property {'draining'|'stop_backend'|'done'|'cancelled'|'failed'} phase
 * @property {{pid: number, startedAt: number, name: string}} backend the process to replace
 * @property {number} fromGeneration
 * @property {string|null} commit
 * @property {{actor: string, taskId: string|null}} requestedBy
 * @property {import('../main-rights/update-authorization.js').RuntimeAuthorization|null} [authorization] of MAIN's right
 * @property {number} requestedAt
 * @property {number} updatedAt
 * @property {object|null} drain
 * @property {string} [interruptedDrainId] only when the previous backend died during drain
 * @property {number|null} stopRequestedAt
 * @property {{generation: number, process: object, restartMs: number}|null} result
 * @property {string|null} reason
 */

const REFUSALS = Object.freeze({
  desktop_restart_unsupported: 'The installed desktop app cannot restart the backend safely. Update the app, or use its menu to restart the backend.',
  runtime_identity_unavailable: 'The process identity of this backend is unknown. It is read again every half minute: try later.',
  restart_in_progress: 'A restart is already in progress.',
  desktop_handover_in_progress: 'An app update is in progress.',
  activation_in_progress: 'A runtime activation is in progress.',
  runtime_drain_active: 'The runtime is already drained.',
  last_result_unreported: 'The result of the last restart could not be reported yet. Try again.',
});

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean} whether a desktop app supervises this backend
 */
export function underDesktop(env = process.env) {
  return supervisorPid(env) !== null || env.PORTAL_DESKTOP_MANAGED === '1';
}

/** @param {string} stateDir @returns {string} */
export function managedRestartFile(stateDir) {
  return path.join(continuityDir(stateDir), 'managed-restart.json');
}

/** @param {string} stateDir @returns {RestartRecord|null} */
export function readManagedRestart(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(managedRestartFile(stateDir), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('[managed-restart] record unreadable:', error.message);
    return null;
  }
}

/**
 * @param {object} options
 * @param {string} options.stateDir
 * @param {{flush?: () => void}} options.stateGraph
 * @param {ReturnType<typeof import('./drain.js').createRuntimeDrain>} options.drain
 * @param {() => {commit: string|null, generation: number, process: object|null}} options.identity
 * @param {() => string|null} options.otherHandover the refusal reason of a handover that is in progress
 * @param {(onError: (error: Error) => void) => void} options.replaceSelf starts the successor and exits, without the app
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {() => number} [options.now]
 * @param {number} [options.stopDeadlineMs] how long the starter has to stop this process
 * @param {number} [options.recordRetryMs]
 * @param {() => void} [options.reportLast] delivers the result of the last restart, whose record a new one replaces
 */
export function createManagedRestart({
  stateDir,
  stateGraph,
  drain,
  identity,
  otherHandover,
  replaceSelf,
  env = process.env,
  now = Date.now,
  stopDeadlineMs = STOP_DEADLINE_MS,
  recordRetryMs,
  reportLast = () => {},
}) {
  function open() {
    let record = readManagedRestart(stateDir);
    return record && !TERMINAL_PHASES.has(record.phase) ? record : null;
  }

  /** @returns {{reason: string, message: string}|null} why no restart can start now */
  function refusal() {
    let reason = null;
    if (underDesktop(env) && env.PORTAL_DESKTOP_RESTART !== '1') reason = 'desktop_restart_unsupported';
    else if (!identity().process) reason = 'runtime_identity_unavailable';
    else if (open()) reason = 'restart_in_progress';
    else reason = otherHandover() ?? (admissionHold() ? 'runtime_drain_active' : null);
    return reason && {
      reason,
      message: REFUSALS[reason] ?? reason,
    };
  }

  /** @param {RestartRecord} record @param {Partial<RestartRecord>} change */
  function advance(record, change) {
    Object.assign(record, change, { updatedAt: now() });
    writeDurable(managedRestartFile(stateDir), record);
  }

  // The record first: the app must not stop a backend that has taken up work again. While the record cannot be
  // written, the request to stop is still open, so the hold stays too.
  async function giveUp(record, drainId, phase, reason) {
    console.error(`[managed-restart] ${record.id} ${phase}: ${reason}`);
    await untilRecorded(() => advance(record, { phase, reason }), {
      label: `[managed-restart] ${record.id} ${phase}`,
      retryMs: recordRetryMs,
    });
    if (drain.active?.id === drainId) await drain.release();
  }

  // Resolves only while this process still runs, so an answer means the restart did not happen.
  function notReplaced() {
    return new Promise(resolve => {
      let timer = setTimeout(() => resolve('The backend was not stopped in time.'), stopDeadlineMs);
      if (underDesktop(env)) return;
      replaceSelf(error => {
        clearTimeout(timer);
        resolve(error.message);
      });
    });
  }

  async function handOver(record, deadlineMs) {
    let drainId = restartDrainId(record.id);
    try {
      let drained = await drain.drain({
        drainId,
        reason: 'The Portal restarts: stop at the next safe checkpoint; the run resumes after the restart.',
        deadlineMs,
        generation: record.fromGeneration,
      });
      let counts = {
        ...drained.counts,
        drainMs: drained.settledAt - drained.startedAt,
      };
      record.drain = counts;
      if (drained.outcome !== 'drained') {
        await giveUp(record, drainId, 'cancelled', `${counts.unsettled} running tasks reached no checkpoint before the deadline.`);
        return;
      }
      if (readGeneration(stateDir)?.generation !== record.fromGeneration) throw new Error('Another backend owns the state now.');
      stateGraph.flush?.();
      advance(record, {
        phase: 'stop_backend',
        stopRequestedAt: now(),
      });
      await giveUp(record, drainId, 'cancelled', await notReplaced());
    } catch (error) {
      await giveUp(record, drainId, 'failed', error.message);
    }
  }

  return {
    refusal,
    /**
     * Start one restart; the drain runs in the background.
     * @param {object} request
     * @param {string} request.actor
     * @param {string|null} [request.taskId]
     * @param {string} [request.id] of the entry in the history of the rights
     * @param {RestartRecord['authorization']} [request.authorization]
     * @param {number} [request.deadlineMs]
     * @param {(record: RestartRecord) => void} [request.onNotRestarted] called when this process goes on
     * @returns {{ok: true, id: string}|{ok: false, reason: string, message: string}}
     */
    start({ actor, taskId = null, id = randomUUID(), authorization = null, deadlineMs = DRAIN_DEADLINE_MS, onNotRestarted }) {
      let refused = refusal();
      if (refused) return { ok: false, ...refused };
      try {
        reportLast();
      } catch (error) {
        console.error('[managed-restart] last result not reported:', error.message);
        return {
          ok: false,
          reason: 'last_result_unreported',
          message: REFUSALS.last_result_unreported,
        };
      }
      let { commit, generation, process: backend } = identity();
      let at = now();
      /** @type {RestartRecord} */
      let record = {
        id,
        phase: 'draining',
        backend: /** @type {RestartRecord['backend']} */ (backend),
        fromGeneration: generation,
        commit,
        requestedBy: {
          actor,
          taskId,
        },
        authorization,
        requestedAt: at,
        updatedAt: at,
        drain: null,
        stopRequestedAt: null,
        result: null,
        reason: null,
      };
      writeDurable(managedRestartFile(stateDir), record);
      console.error(`[managed-restart] ${record.id} requested by ${actor}`);
      handOver(record, deadlineMs)
        .then(() => onNotRestarted?.(record))
        .catch(error => console.error(`[managed-restart] ${record.id}:`, error.message));
      return {
        ok: true,
        id: record.id,
      };
    },
    /**
     * Complete the restart a former backend began, once that process is proven gone and this one is healthy.
     * @param {{claimedAt: number, health: () => Promise<{ok: boolean, checks: Array<{name: string, state: string}>}>}} runtime
     * @returns {Promise<RestartRecord|null>} the record when this call ended it
     */
    async settle({ claimedAt, health }) {
      let record = open();
      let own = identity();
      if (!record || !own.process || own.generation <= record.fromGeneration) return null;
      if (!['gone', 'reused'].includes(processState(record.backend))) return null;
      if (record.phase === 'draining') {
        advance(record, {
          phase: 'failed',
          interruptedDrainId: restartDrainId(record.id),
          reason: 'The backend ended during the drain.',
        });
      } else {
        let { ok, checks } = await health();
        if (!ok && now() - claimedAt < HEALTH_DEADLINE_MS) return null;
        let failed = checks.filter(check => !['ok', 'skipped'].includes(check.state)).map(check => check.name).join(', ');
        advance(record, {
          phase: ok ? 'done' : 'failed',
          reason: ok ? null : `The restarted backend is not healthy: ${failed}.`,
          result: {
            generation: own.generation,
            process: own.process,
            restartMs: claimedAt - (record.stopRequestedAt ?? record.requestedAt),
          },
        });
      }
      console.error(`[managed-restart] ${record.id} ${record.phase}${record.reason ? `: ${record.reason}` : ''}`);
      return record;
    },
  };
}
