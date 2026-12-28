import { exitEvidence, recoveryFinal, resumeEvidence } from '../orchestration/run-recovery.js';
// What a backend decides at load about a task the previous backend left running. A run is marked lost only
// when nothing shows it ended or still lives, in this order:
// 1. the Agent Pool result store: a finished task whose result Portal had not recorded yet is adopted;
// 2. the agent process identity (PID, start time, name from the slot ledger): a live agent is not lost;
// 3. the safe checkpoint: a run the drain suspended (the run guard recorded the checkpoint) is suspended;
// 4. otherwise the run is lost, and the board resumes it.
import fs from 'node:fs';
import path from 'node:path';

import { identityState, readProcessTable } from '../../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { SUSPEND_REACHED_SUFFIX } from '../../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';

const POOL_STATUSES = {
  done: 'done',
  error: 'error',
  cancelled: 'cancelled',
};

/**
 * @typedef {'adopted'|'process_alive'|'process_unverified'|'suspended'|'lost'} LoadOutcome
 */

/**
 * @param {string} file
 * @returns {any}
 */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * The run-control file name of a task (pool run-controls.js).
 * @param {string} taskId
 * @returns {string}
 */
function controlName(taskId) {
  return `${String(taskId).replace(/[^a-zA-Z0-9._-]+/g, '_')}.json`;
}

/**
 * @param {object} options
 * @param {string} options.ledgerDir the Agent Pool ledger (results/ and slots.json)
 * @param {string} options.runControlsDir the Agent Pool run-control files
 * @param {() => import('../../../packages/agent-pool-mcp/src/operations/process-identity.js').ProcessTable} [options.readTable]
 * @param {() => number} [options.now]
 * @returns {(taskId: string, task: object) => {task: object, outcome: LoadOutcome}}
 */
export function createLoadReconciler({ ledgerDir, runControlsDir, readTable = () => readProcessTable(), now = Date.now }) {
  let table = null;
  let tableRead = false;
  let slots = null;

  function runningSlot(taskId) {
    slots ??= readJson(path.join(ledgerDir, 'slots.json'))?.slots ?? {};
    return Object.values(slots).find(item => item?.taskId === taskId && item.status === 'running');
  }

  function validIdentity(identity) {
    return Number.isSafeInteger(identity?.pid) && identity.pid > 0 && Number.isFinite(identity.startedAt)
      && typeof identity.name === 'string' && identity.name.length > 0;
  }

  function processState(identity) {
    if (!validIdentity(identity)) return 'unknown';
    if (!tableRead) {
      tableRead = true;
      try {
        table = readTable();
      } catch {
        return 'unknown';
      }
    }
    if (!table?.rows?.size) return 'unknown';
    return identityState(identity, table);
  }

  return (taskId, task) => {
    let at = now();
    let stored = readJson(path.join(ledgerDir, 'results', `${encodeURIComponent(taskId)}.json`));
    let adopted = adoptStoredResult(taskId, task, stored, at);
    if (adopted) return adopted;
    let slot = runningSlot(taskId);
    let identity = slot?.identity ?? task.continuity?.process ?? null;
    let state = processState(identity);
    if (state === 'alive' || (state === 'unknown' && validIdentity(identity))) {
      let outcome = state === 'alive' ? 'process_alive' : 'process_unverified';
      return {
        outcome,
        task: {
          ...task,
          continuity: {
            outcome,
            process: identity,
            at,
          },
        },
      };
    }
    let reached = readJson(path.join(runControlsDir, `${controlName(taskId)}${SUSPEND_REACHED_SUFFIX}`));
    if (reached) {
      return {
        outcome: 'suspended',
        task: {
          ...task,
          status: 'done',
          completedAt: reached.at ?? at,
          suspended: {
            at: reached.at ?? at,
            reason: reached.reason ?? null,
            sessionId: task.sessionId ?? null,
          },
          continuity: {
            outcome: 'suspended',
            at,
          },
        },
      };
    }
    if (state === 'unknown' && (slot || task.continuity?.outcome === 'process_unverified')) {
      return {
        outcome: 'process_unverified',
        task: { ...task, continuity: { outcome: 'process_unverified', process: null, at } },
      };
    }
    return {
      outcome: 'lost',
      task: {
        ...task,
        status: 'lost',
        error: 'Server restarted',
        completedAt: at,
        continuity: {
          outcome: 'lost',
          at,
        },
      },
    };
  };
}

/** Use the same terminal evidence on load and after a late admission lookup. */
export function adoptStoredResult(taskId, task, stored, at) {
  let status = POOL_STATUSES[stored?.status];
  if (status && stored.taskId === taskId) {
    let result = stored.result ?? null;
    return {
      outcome: 'adopted',
      task: {
        ...task,
        status,
        completedAt: stored.completedAt ?? at,
        ...(stored.error ? { error: stored.error } : {}),
        ...(result?.sessionId ? { sessionId: result.sessionId } : {}),
        ...resumeEvidence(result),
        ...(stored.status === 'error' ? exitEvidence(result, taskId) : {}),
        ...(stored.status === 'done' ? { reviewFinal: null, ...recoveryFinal(stored.error ? null : result, taskId) } : {}),
        ...(result?.providerLimit ? { providerLimit: result.providerLimit } : {}),
        ...(result?.unpackFailed ? { unpackFailed: true } : {}),
        ...(result?.stopped ? { stopped: result.stopped } : {}),
        ...(task.softTimeout ? { softTimeout: result?.softTimeout === true } : {}),
        ...(status === 'cancelled' && result?.stop?.ended === false ? { stopUnproven: true } : {}),
        ...(result?.suspended ? {
          suspended: {
            ...result.suspended,
            sessionId: result.sessionId ?? task.sessionId ?? null,
          },
        } : {}),
        continuity: {
          outcome: 'adopted',
          at,
        },
      },
    };
  }
  return null;
}
