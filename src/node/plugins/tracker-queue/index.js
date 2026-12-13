import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { createBoardDispatcher } from '../../tracker-queue/board-dispatcher.js';
import { createTaskSource } from '../../tracker-queue/task-sources.js';
import '../../tracker-queue/google-sheets-source.js';
import { createTrackerQueue } from '../../tracker-queue/tracker-queue.js';
import { registerAmendment, unregisterAmendment } from '../../tracker-queue/amendments.js';
import { getWorkflowBoardService } from '../../workflow-board-service.js';
import { portalStateDir } from '../../ops/portal-paths.js';

/** Only one backend sharing a portal config runs this plugin (see PluginLoader). */
export const singleton = true;

let timer = null;
let running = false;
let polling = false;
let tickNow = null;
/** @type {{ since: number, message: string } | null} */
let authRequired = null;
/** @type {{ sourceId: string, owner: string, boardId: string | null } | null} */
let watching = null;
/** @type {{ at: number, error: string | null } | null} */
let lastPoll = null;
/** @type {{ at: number, taskIds: string[] } | null} */
let lastClaim = null;

/**
 * Whether the running queue lost its task source's sign-in (a poll failed with `google_auth_required`).
 * The flag clears with the next poll that reaches the source.
 * @returns {{ running: boolean, authRequired: { since: number, message: string } | null }}
 */
export function queueAuthState() {
  return {
    running,
    authRequired,
  };
}

/**
 * What the workflow board shows about the queue: the auth state, what it watches and the last poll.
 * @returns {ReturnType<typeof queueAuthState> & { watching: typeof watching, lastPoll: typeof lastPoll, lastClaim: typeof lastClaim }}
 */
export function queueStatus() {
  return {
    ...queueAuthState(),
    watching,
    lastPoll,
    lastClaim,
  };
}

/** A new sign-in resolves the loss; the next poll (started now) raises it again if the source still refuses. */
export function signedIn() {
  authRequired = null;
  tickNow?.();
}

/**
 * Track sign-in loss from a poll outcome; the first failure of a loss raises one alert.
 * @param {Error | null} error
 * @param {(alert: import('../../tracker-queue/tracker-queue.js').TrackerAlert) => void} onAlert
 * @param {() => number} [now]
 */
export function noteAuthOutcome(error, onAlert, now = Date.now) {
  if (error?.code !== 'google_auth_required') {
    if (!error) authRequired = null;
    return;
  }
  if (authRequired) return;
  authRequired = {
    since: now(),
    message: error.message,
  };
  onAlert({
    type: 'tracker',
    reason: 'google_auth_required',
    message: `The tracker queue cannot reach Google Sheets: ${error.message} Re-authorize in the portal.`,
  });
}

/**
 * An installation is this machine plus its profile (the desktop app's AGENT_POOL_PROFILE_DIR), so two apps
 * with separate profiles never share claims.
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
export function defaultInstallationId(env = process.env) {
  let host = os.hostname().split('.')[0].toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  let profile = env.AGENT_POOL_PROFILE_DIR || portalStateDir(env);
  return `${host}-${crypto.createHash('sha256').update(`${os.hostname()}\n${profile}`).digest('hex').slice(0, 8)}`;
}

/**
 * With `onlyInstallation` set, only that installation runs the queue (the one holding the task source's
 * sign-in), and other backends sharing the portal config do not even take the singleton lease.
 * @param {{ onlyInstallation?: string }} config
 * @returns {boolean}
 */
export function runsHere(config) {
  return !config.onlyInstallation || config.onlyInstallation === defaultInstallationId();
}

/**
 * Tracker queue plugin. Config (`plugins["tracker-queue"]` in the portal config):
 * `workerId`, `source` ({ type, ... }), optional `installationId`, `onlyInstallation`, `fields`, `skipStatuses`,
 * `eligibleStatuses`, `claimedPatch`, `donePatch`, `failedPatch`, `waitingPatch`, `dateFormat`, `notifications`, `concurrency`,
 * `leaseTtlMs`, `settleMs`, `maxWriteLagMs`, `pollIntervalMs`, `boardId`, `columnId`, `autoRun`, `contextFields`, `cardFields`,
 * `inputFields`, `statusEvents`, `coalesceMs`.
 * A Google Sheets source reaches Google through the google-workspace plugin's service.
 * @param {{ mcpProxy?: object, services?: { get: (name: string) => any } }} portalAPI
 * @param {object} config
 * @param {{ services: { get: (name: string) => any } }} [scope]
 */
export async function init(portalAPI, config, scope) {
  if (!config.workerId || !config.source) {
    console.error('[tracker-queue] workerId and source are required; the queue is off.');
    return;
  }
  let source = createTaskSource(config.source, {
    services: scope?.services ?? portalAPI.services,
  });
  let onAlert = alert => portalAPI.mcpProxy?.pluginLoader?.dispatchAlert(alert);
  let dispatcher = createBoardDispatcher({
    service: getWorkflowBoardService(portalAPI.mcpProxy ?? null),
    boardId: config.boardId,
    columnId: config.columnId,
    sourceId: source.id,
    owner: config.workerId,
    autoRun: config.autoRun,
    contextFields: config.contextFields,
    cardFields: config.cardFields,
    onAlert,
  });
  let queue = createTrackerQueue({
    ...config,
    source,
    dispatcher,
    installationId: config.installationId || defaultInstallationId(),
    stateDir: path.join(portalStateDir(), 'tracker-queue'),
    onAlert,
  });

  let tick = async () => {
    if (polling) return;
    polling = true;
    try {
      let result = await queue.poll();
      if (!result.busy) noteAuthOutcome(null, onAlert);
      for (let item of result.claimed) {
        console.error(`[tracker-queue] ${queue.owner} took task ${item.taskId} as ${item.sessionId}`);
      }
      lastPoll = {
        at: Date.now(),
        error: null,
      };
      if (result.claimed.length) {
        lastClaim = {
          at: lastPoll.at,
          taskIds: result.claimed.map(item => item.taskId),
        };
      }
    } catch (error) {
      lastPoll = {
        at: Date.now(),
        error: error.message,
      };
      noteAuthOutcome(error, onAlert);
      console.error('[tracker-queue] poll failed:', error.message);
    } finally {
      polling = false;
    }
  };
  let baseMs = config.pollIntervalMs ?? 60_000;
  // A source with a daily request budget stretches the interval so the queue leaves room for agents.
  let schedule = () => {
    if (!running) return;
    timer = setTimeout(async () => {
      await tick();
      schedule();
    }, source.pollDelayMs?.(baseMs) ?? baseMs);
    timer.unref?.();
  };
  tickNow = tick;
  // An owner's scope amendment is written to the row and picked up by the next poll, started now.
  registerAmendment(source.id, async (args) => {
    let result = await queue.amendInput(args);
    if (result.ok) tickNow?.();
    return result;
  });
  running = true;
  watching = {
    sourceId: source.id,
    owner: queue.owner,
    boardId: config.boardId ?? null,
  };
  tick().then(schedule);
  console.error(`[tracker-queue] watching ${source.id} as ${queue.owner}`);
}

export async function destroy() {
  if (watching) unregisterAmendment(watching.sourceId);
  running = false;
  if (timer) clearTimeout(timer);
  timer = null;
  tickNow = null;
  authRequired = null;
  watching = null;
  lastPoll = null;
  lastClaim = null;
}

export default {
  singleton,
  runsHere,
  init,
  destroy,
};
