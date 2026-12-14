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
 * @typedef {'adopted'|'process_alive'|'suspended'|'lost'} LoadOutcome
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
  let slots = null;

  function slotIdentity(taskId) {
    slots ??= readJson(path.join(ledgerDir, 'slots.json'))?.slots ?? {};
    let slot = Object.values(slots).find(item => item?.taskId === taskId && item.status === 'running');
    return slot?.identity ?? null;
  }

  function processState(identity) {
    if (!identity) return 'unknown';
    try {
      table ??= readTable();
    } catch {
      return 'unknown';
    }
    return identityState(identity, table);
  }

  return (taskId, task) => {
    let at = now();
    let stored = readJson(path.join(ledgerDir, 'results', `${encodeURIComponent(taskId)}.json`));
    let status = POOL_STATUSES[stored?.status];
    if (status) {
      let result = stored.result ?? null;
      return {
        outcome: 'adopted',
        task: {
          ...task,
          status,
          completedAt: stored.completedAt ?? at,
          ...(stored.error ? { error: stored.error } : {}),
          ...(result?.sessionId ? { sessionId: result.sessionId } : {}),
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
    let identity = slotIdentity(taskId);
    if (processState(identity) === 'alive') {
      return {
        outcome: 'process_alive',
        task: {
          ...task,
          continuity: {
            outcome: 'process_alive',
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
