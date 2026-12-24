import { postJson } from '../../common/http.js';
import { portalCycle } from '../../services/portal-client.js';
import { stateSync } from '../../state-sync.js';
import { tPortal } from '../../common/localization.js';
import { taskDisplayStatus } from '../../../src/iso/workflow-card-facts.js';

const DONE_STATUSES = new Set([
  'done',
  'completed',
  'failed',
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

function cardState(task, id, chats) {
  let matches = Object.keys(chats).filter(key => chats[key].pendingTaskId === id);
  let chatId = task.chatId || (matches.length === 1 ? matches[0] : null);
  let linked = chatId && chats[chatId];
  if (task.projectId && linked?.projectId && task.projectId !== linked.projectId) linked = null;
  return {
    status: taskDisplayStatus(task) || task.type || 'running',
    updatedAt: task.updatedAt ?? null,
    startedAt: task.startedAt ?? null,
    eventCount: task.eventCount ?? task.events?.length,
    chatId: linked ? chatId : undefined,
    chatName: linked?.name,
  };
}

// A missing record during replay is not a loss. Only the task owner can publish a terminal state.
function followDelegations(source, { onBusy, onTasks, onFinished, onFailure, onRecovered }) {
  let subscriptions = [];
  let generation = 0;

  function stop() {
    generation++;
    for (let off of subscriptions.splice(0)) off();
  }

  function start(taskIds) {
    stop();
    let run = generation;
    let ready = false;
    let failed = false;
    let busy = true;
    let terminal = new Set();
    let seen = new Map();
    onBusy(true);

    function refresh() {
      if (!ready || generation !== run || failed) return;
      let tasks = source.get('tasks');
      if (!tasks) return;
      let chats = source.get('chats') || {};
      let changes = {};
      for (let id of taskIds) {
        if (terminal.has(id) || !Object.hasOwn(tasks, id) || !tasks[id]) continue;
        let card = cardState(tasks[id], id, chats);
        let signature = JSON.stringify(card);
        if (signature === seen.get(id)) continue;
        seen.set(id, signature);
        changes[id] = card;
        if (isFinishedTaskStatus(tasks[id].status || tasks[id].type || 'running')) terminal.add(id);
      }
      if (busy) onBusy(false);
      busy = false;
      if (Object.keys(changes).length) onTasks(changes);
      if (generation === run && taskIds.every(id => terminal.has(id))) {
        stop();
        onFinished(true);
      }
    }

    function handleStatus(status) {
      if (generation !== run) return;
      if (status === 'closed' && !failed) {
        failed = true;
        onFailure(new Error(tPortal('live.disconnected')));
      } else if (status === 'open' && failed) {
        failed = false;
        onRecovered();
        refresh();
      }
    }

    subscriptions.push(source.on('tasks', refresh), source.on('chats', refresh), source.onStatus(handleStatus));
    ready = true;
    refresh();
  }

  return { start, stop, get running() { return subscriptions.length > 0; } };
}

/**
 * Follows a delegation board through the shared task stream. The fallback polls for one chat view.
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
 * @param {Pick<typeof stateSync, 'get'|'on'|'onStatus'> | null} [options.taskSource]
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
  taskSource = portalCycle ? stateSync : null,
  intervalMs = 3000,
  maxFailures = 5,
  maxMissing = 5,
}) {
  if (taskSource) return followDelegations(taskSource, { onTasks, onFinished, onBusy, onFailure, onRecovered });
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
          let finished = new Set();
          for (let taskId of taskIds) {
            let task = tasks[taskId];
            if (task) {
              missing.delete(taskId);
              states[taskId] = { ...task, status: taskDisplayStatus(task) || task.status };
              if (isFinishedTaskStatus(task.status)) finished.add(taskId);
              continue;
            }
            let misses = (missing.get(taskId) || 0) + 1;
            missing.set(taskId, misses);
            if (misses >= maxMissing) {
              states[taskId] = { status: 'lost' };
              finished.add(taskId);
            }
          }
          onTasks(states);
          if (taskIds.every((taskId) => finished.has(taskId))) {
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
