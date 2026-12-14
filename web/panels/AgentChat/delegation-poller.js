import { postJson } from '../../common/http.js';

const DONE_STATUSES = new Set([
  'done',
  'error',
  'cancelled',
  'lost',
]);

/**
 * @param {string} status
 * @returns {boolean}
 */
export function isFinishedTaskStatus(status) {
  return DONE_STATUSES.has(status);
}

/**
 * @param {string[]} taskIds
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<Record<string, object>>}
 */
async function fetchTaskStates(taskIds, { signal } = {}) {
  let data = await postJson('/api/state/tasks', { taskIds }, { signal });
  return data?.tasks || {};
}

/**
 * Polls the status of a delegation board's tasks for one chat view.
 *
 * - One poll at a time: a slow answer is not overtaken by the next tick.
 * - Loading: `onBusy(true)` until the first answer, so the board says it is not current yet.
 * - Failure: `onFailure(error)` once per failure streak; polling continues and `onRecovered()` follows the next
 *   answer. After `maxFailures` failed polls in a row it stops (the host offers Retry).
 * - A task the answer keeps missing for `maxMissing` polls is reported as `lost`, so its card does not run forever.
 * - `stop()` (chat switch, panel destroy) aborts the poll in flight and drops its answer.
 * @param {object} options
 * @param {(tasks: Record<string, object>) => void} options.onTasks Task states by id, missing tasks as `lost`
 * @param {(finished: boolean) => void} [options.onFinished] Every task finished
 * @param {(busy: boolean) => void} [options.onBusy]
 * @param {(error: unknown) => void} [options.onFailure]
 * @param {() => void} [options.onRecovered]
 * @param {typeof fetchTaskStates} [options.fetchTasks]
 * @param {number} [options.intervalMs]
 * @param {number} [options.maxFailures]
 * @param {number} [options.maxMissing]
 */
export function createDelegationPoller({
  onTasks,
  onFinished = () => {},
  onBusy = () => {},
  onFailure = () => {},
  onRecovered = () => {},
  fetchTasks = fetchTaskStates,
  intervalMs = 3000,
  maxFailures = 5,
  maxMissing = 5,
}) {
  let timer = null;
  let controller = null;
  let generation = 0;

  let stop = () => {
    generation += 1;
    clearInterval(timer);
    timer = null;
    controller?.abort();
    controller = null;
  };

  return {
    /** @param {string[]} taskIds */
    start(taskIds) {
      stop();
      let run = generation;
      let inFlight = false;
      let answered = false;
      let failures = 0;
      let missing = new Map();
      onBusy(true);

      let poll = async () => {
        if (inFlight || run !== generation) return;
        inFlight = true;
        controller = new AbortController();
        try {
          let tasks = await fetchTasks(taskIds, { signal: controller.signal });
          if (run !== generation) return;
          if (!answered) {
            answered = true;
            onBusy(false);
          }
          if (failures) onRecovered();
          failures = 0;
          let states = {};
          for (let taskId of taskIds) {
            let task = tasks[taskId];
            if (task) {
              missing.delete(taskId);
              states[taskId] = task;
              continue;
            }
            let misses = (missing.get(taskId) || 0) + 1;
            missing.set(taskId, misses);
            if (misses >= maxMissing) states[taskId] = { status: 'lost' };
          }
          onTasks(states);
          if (taskIds.every((taskId) => isFinishedTaskStatus(states[taskId]?.status))) {
            stop();
            onFinished(true);
          }
        } catch (error) {
          if (run !== generation || /** @type {any} */ (error)?.name === 'AbortError') return;
          failures += 1;
          if (failures === 1) onFailure(error);
          if (failures >= maxFailures) {
            stop();
            onBusy(false);
          }
        } finally {
          inFlight = false;
        }
      };

      timer = setInterval(poll, intervalMs);
    },

    stop,

    get running() {
      return timer !== null;
    },
  };
}
