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
import { processState } from './release-launch.js';

export const DRAIN_DEADLINE_MS = 5 * 60_000;
const STOP_DEADLINE_MS = 15_000;
const FAILURE_RECORD_TIMEOUT_MS = 5_000;
const RECORD_RETRY_MS = 1000;
const HEALTH_DEADLINE_MS = 60_000;
/** How long an open phase may take until the next one or the result is recorded. */
export const RESTART_LIMITS_MS = Object.freeze({
  draining: DRAIN_DEADLINE_MS + STOP_DEADLINE_MS,
  stop_backend: STOP_DEADLINE_MS + HEALTH_DEADLINE_MS,
});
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
  backend_shutting_down: 'The backend is shutting down.',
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
 * @param {(onError: (error: Error) => Promise<void>, options?: {signal: AbortSignal}) => (() => void)|void} options.replaceSelf starts the successor and exits, without the app
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {() => number} [options.now]
 * @param {number} [options.stopDeadlineMs] how long the starter has to stop this process
 * @param {number} [options.recordRetryMs]
 * @param {number} [options.failureRecordTimeoutMs] bounded retry window for failure persistence during shutdown
 * @param {() => void} [options.reportLast] delivers the result of the last restart, whose record a new one replaces
 * @returns {{refusal: () => {reason: string, message: string}|null, stop: () => void, start: (request: object) => {ok: true, id: string}|{ok: false, reason: string, message: string}, settle: (runtime: object) => Promise<RestartRecord|null>}}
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
  failureRecordTimeoutMs = FAILURE_RECORD_TIMEOUT_MS,
  reportLast = () => {},
}) {
  let stopping = false;
  let activeStopTimer = null;

  function clearActiveStopTimer() {
    if (activeStopTimer === null) return;
    clearTimeout(activeStopTimer);
    activeStopTimer = null;
  }

  function open() {
    let record = readManagedRestart(stateDir);
    return record && !TERMINAL_PHASES.has(record.phase) ? record : null;
  }

  /** @returns {{reason: string, message: string}|null} why no restart can start now */
  function refusal() {
    let reason = null;
    if (stopping) reason = 'backend_shutting_down';
    else if (underDesktop(env) && env.PORTAL_DESKTOP_RESTART !== '1') reason = 'desktop_restart_unsupported';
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

  function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
  }

  // Attempt #1 runs synchronously so a healthy-disk terminal record is durable before returning.
  // Retries stay unbounded while !stopping (holding drain until written) and bounded once stopping.
  function persistTerminal(record, phase, reason) {
    let label = `[managed-restart] ${record.id} ${phase}`;
    console.error(`${label}: ${reason}`);
    try {
      advance(record, {
        phase,
        reason,
      });
      return Promise.resolve();
    } catch (firstError) {
      console.error(`${label} not recorded, trying again:`, errorMessage(firstError));
      let retryMs = recordRetryMs ?? RECORD_RETRY_MS;
      let stoppingSince = stopping ? now() : null;
      return (async () => {
        let lastError = firstError;
        for (;;) {
          if (stopping) {
            if (stoppingSince === null) stoppingSince = now();
            if (now() - stoppingSince >= failureRecordTimeoutMs) {
              console.error(`${label} not recorded before shutdown timeout:`, errorMessage(lastError));
              throw lastError;
            }
          }
          let waitMs = stopping
            ? Math.min(retryMs, Math.max(0, failureRecordTimeoutMs - (now() - stoppingSince)))
            : retryMs;
          await new Promise(resolve => setTimeout(resolve, waitMs));
          try {
            advance(record, {
              phase,
              reason,
            });
            return;
          } catch (error) {
            lastError = error;
          }
        }
      })();
    }
  }

  async function handOver(record, deadlineMs, onNotRestarted) {
    let drainId = restartDrainId(record.id);
    let ackPromise = null;

    function settleTerminal(phase, reason) {
      clearActiveStopTimer();
      if (ackPromise) return ackPromise;
      ackPromise = persistTerminal(record, phase, reason);
      ackPromise.then(async () => {
        if (!stopping && drain.active?.id === drainId) {
          await drain.release();
        }
        if (!stopping) {
          await onNotRestarted?.(record);
        }
      }, () => {}).catch(error => {
        console.error(`[managed-restart] ${record.id}:`, errorMessage(error));
      });
      return ackPromise;
    }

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
      if (stopping) return;
      if (drained.outcome !== 'drained') {
        await settleTerminal(
          'cancelled',
          `${counts.unsettled} running tasks reached no checkpoint before the deadline.`,
        );
        return;
      }
      if (readGeneration(stateDir)?.generation !== record.fromGeneration) {
        throw new Error('Another backend owns the state now.');
      }
      stateGraph.flush?.();
      if (stopping) return;
      advance(record, {
        phase: 'stop_backend',
        stopRequestedAt: now(),
      });
      let attemptAbort = new AbortController();
      let cancelReplace = null;
      activeStopTimer = setTimeout(() => {
        activeStopTimer = null;
        if (stopping) return;
        let timeoutReason = 'The backend was not stopped in time.';
        if (!underDesktop(env)) {
          attemptAbort.abort(new Error(timeoutReason));
          if (typeof cancelReplace === 'function') {
            try {
              cancelReplace();
            } catch (cancelError) {
              console.error(`[managed-restart] ${record.id} cancel failed:`, errorMessage(cancelError));
            }
          }
        }
        settleTerminal('cancelled', timeoutReason);
      }, stopDeadlineMs);
      if (underDesktop(env)) return;
      let onError = error => settleTerminal(
        stopping ? 'failed' : 'cancelled',
        errorMessage(error),
      );
      try {
        cancelReplace = replaceSelf(onError, {
          signal: attemptAbort.signal,
        }) ?? null;
      } catch (error) {
        await settleTerminal(
          stopping ? 'failed' : 'cancelled',
          errorMessage(error),
        );
      }
    } catch (error) {
      await settleTerminal('failed', errorMessage(error));
    }
  }

  return {
    refusal,
    stop() {
      stopping = true;
      clearActiveStopTimer();
    },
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
    start({
      actor,
      taskId = null,
      id = randomUUID(),
      authorization = null,
      deadlineMs = DRAIN_DEADLINE_MS,
      onNotRestarted,
    }) {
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
      let {
        commit,
        generation,
        process: backend,
      } = identity();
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
      handOver(record, deadlineMs, onNotRestarted)
        .catch(error => console.error(`[managed-restart] ${record.id}:`, errorMessage(error)));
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
