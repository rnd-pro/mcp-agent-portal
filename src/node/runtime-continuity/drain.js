// The drain before a runtime handover: hold admission and tracker intake, ask every running agent task to stop
// at its next safe checkpoint (Agent Pool `suspend_task`: the running tool call finishes, the next one is
// refused before it starts and the session stays resumable), and wait for the tasks to settle within a
// deadline. A board run of a suspended task keeps a suspension record, so its card is queued again and the
// next generation resumes the session. Nothing is killed: a task that does not reach a checkpoint before
// the deadline is reported unsettled, and the caller decides (an activation stops there).
import { normalizeWorkflowRunInput } from '../../iso/workflow-board.js';
import { clearAdmissionHold, setAdmissionHold, settleBoardAdmissions } from './admission-hold.js';

const LIVE_RUN_STATUSES = new Set([
  'requested',
  'running',
  'recovering',
]);

/**
 * @typedef {object} DrainRecord
 * @property {string} id
 * @property {number|null} generation
 * @property {string|null} activationId
 * @property {string} reason
 * @property {number} startedAt
 * @property {number} deadlineAt
 * @property {number} settledAt
 * @property {'drained'|'deadline'} outcome
 * @property {boolean} intakeSettled
 * @property {boolean} boardSettled
 * @property {{tasks: number, runs: number, suspendRequested: number, suspended: number, finished: number, unsettled: number, queuedBefore: number, queuedAfter: number}} counts
 * @property {{suspended: string[], finished: string[], unsettled: string[], refused: string[]}} taskIds
 */

/**
 * @param {object} result an MCP tool result
 * @returns {any}
 */
function toolJson(result) {
  try {
    return JSON.parse(result?.content?.[0]?.text ?? '');
  } catch {
    return null;
  }
}

/**
 * @param {object} options
 * @param {object} options.stateGraph
 * @param {(name: string, args: object) => Promise<object>} options.callPool an Agent Pool tool call
 * @param {{pause: (reason: string) => Promise<void>|void|null, resume: () => void}} [options.intake] the tracker intake
 * @param {() => number} [options.now]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {number} [options.pollMs]
 */
export function createRuntimeDrain({
  stateGraph,
  callPool,
  intake,
  now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  pollMs = 200,
}) {
  let collection = name => stateGraph.get(name) ?? {};
  let runningTaskIds = () => Object.entries(collection('tasks'))
    .filter(([, task]) => task?.status === 'running')
    .map(([id]) => id);
  let queuedCount = () => Object.keys(collection('workflowQueueEntries')).length;
  /** @type {DrainRecord|null} */
  let active = null;
  let owner = null;
  let releasing = false;

  async function settleBeforeDeadline(pending, deadlineAt) {
    if (!pending) return true;
    let timer;
    try {
      return await Promise.race([
        Promise.resolve(pending).then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, deadlineAt - now())); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Board runs of the drained tasks keep a suspension record: when the task stops at its checkpoint the
  // reconcile settles the run as stopped (suspended) and queues the card again for resume.
  function markRuns(taskIds, reason, at, drainId) {
    let drained = new Set(taskIds);
    let ops = [];
    for (let run of Object.values(collection('workflowRuns'))) {
      if (!LIVE_RUN_STATUSES.has(run?.status)) continue;
      let runTaskIds = (run.taskIds ?? []).filter(id => drained.has(id));
      if (!runTaskIds.length) continue;
      // Release can leave a request on a still running task. Only replace that drain's
      // expired request when Pool accepted the same tasks again. Leave owner pauses alone.
      let pause = run.suspension;
      if (pause) {
        let prior = pause.drainId && stateGraph.get(`runtimeContinuity/drains/${pause.drainId}`);
        if (prior?.outcome !== 'deadline' || pause.reachedAt || pause.settledAt || pause.supersededByRevision
          || !pause.taskIds?.length || !Array.isArray(prior.taskIds?.unsettled)
          || !pause.taskIds.every(id => runTaskIds.includes(id) && prior.taskIds.unsettled.includes(id))) continue;
      }
      ops.push({
        op: 'set',
        path: `workflowRuns/${run.id}`,
        value: normalizeWorkflowRunInput({
          ...run,
          suspension: {
            drainId,
            reason,
            requestedAt: at,
            taskIds: runTaskIds,
          },
        }, { id: run.id, now: at, updatedAt: at }),
      });
    }
    if (ops.length) stateGraph.commit(ops, 'runtime-drain', { durable: true });
    return ops.length;
  }

  function classify(taskIds) {
    let tasks = collection('tasks');
    let suspended = [];
    let finished = [];
    let unsettled = [];
    for (let id of taskIds) {
      let task = tasks[id];
      if (task?.status === 'running') unsettled.push(id);
      else if (task?.suspended) suspended.push(id);
      else finished.push(id);
    }
    return {
      suspended,
      finished,
      unsettled,
    };
  }

  return {
    /** @returns {DrainRecord|null} the drain this process holds, if any */
    get active() {
      return active;
    },
    /**
     * @param {{drainId: string, reason: string, deadlineMs: number, generation?: number|null, activationId?: string|null}} args
     * @returns {Promise<DrainRecord>}
     */
    async drain({ drainId, reason, deadlineMs, generation = null, activationId = null }) {
      if (!drainId) throw new Error('A runtime drain needs an id.');
      if (owner) throw new Error(`A runtime drain (${owner}) is already in progress.`);
      let startedAt = now();
      setAdmissionHold({
        reason,
        drainId,
        since: startedAt,
      });
      owner = drainId;
      try {
        let deadlineAt = startedAt + deadlineMs;
        let intakePending = intake?.pause(reason);
        let intakeSettled = false;
        let boardSettled = false;
        let admissionsSettled = await settleBeforeDeadline(
          Promise.all([
            Promise.resolve(intakePending).then(() => { intakeSettled = true; }),
            settleBoardAdmissions().then(() => { boardSettled = true; }),
          ]), deadlineAt,
        );
        let queuedBefore = queuedCount();
        let taskIds = admissionsSettled ? runningTaskIds() : [];
        let requested = [];
        let refused = [];
        for (let taskId of taskIds) {
          try {
            let answer = toolJson(await callPool('suspend_task', {
              task_id: taskId,
              reason,
            }));
            (answer?.requested ? requested : refused).push(taskId);
          } catch {
            refused.push(taskId);
          }
        }
        let runs = markRuns(requested, reason, startedAt, drainId);
        while (classify(taskIds).unsettled.length && now() < deadlineAt) await sleep(pollMs);
        let settled = classify(taskIds);
        /** @type {DrainRecord} */
        let record = {
          id: drainId,
          generation,
          activationId,
          reason,
          startedAt,
          deadlineAt,
          settledAt: now(),
          outcome: !admissionsSettled || settled.unsettled.length ? 'deadline' : 'drained',
          intakeSettled,
          boardSettled,
          counts: {
            tasks: taskIds.length,
            runs,
            suspendRequested: requested.length,
            suspended: settled.suspended.length,
            finished: settled.finished.length,
            unsettled: settled.unsettled.length,
            queuedBefore,
            queuedAfter: queuedCount(),
          },
          taskIds: {
            ...settled,
            refused,
          },
        };
        stateGraph.commit([
          {
            op: 'set',
            path: `runtimeContinuity/drains/${drainId}`,
            value: record,
          },
        ], 'runtime-drain', { durable: true });
        active = record;
        return record;
      } catch (error) {
        clearAdmissionHold(drainId);
        owner = null;
        intake?.resume();
        throw error;
      }
    },
    /**
     * End the hold without a handover: withdraw the suspension requests not reached yet and resume intake.
     * Runs that already stopped at their checkpoint are queued again by the board as usual.
     */
    async release() {
      if (!owner) return;
      if (!active || releasing) throw new Error(`A runtime drain (${owner}) is already in progress.`);
      releasing = true;
      try {
        for (let taskId of active.taskIds.unsettled) {
          await callPool('suspend_task', {
            task_id: taskId,
            release: true,
          }).catch(() => {});
        }
        active = null;
        clearAdmissionHold(owner);
        owner = null;
        intake?.resume();
      } finally {
        releasing = false;
      }
    },
  };
}
