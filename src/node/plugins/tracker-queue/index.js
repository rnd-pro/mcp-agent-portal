import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBoardDispatcher } from '../../tracker-queue/board-dispatcher.js';
import { queueInputFields } from '../../tracker-queue/input-revision.js';
import { createTaskSource } from '../../tracker-queue/task-sources.js';
import '../../tracker-queue/google-sheets-source.js';
import { createTrackerQueue } from '../../tracker-queue/tracker-queue.js';
import { registerAmendment, unregisterAmendment } from '../../tracker-queue/amendments.js';
import { registerRedelivery, unregisterRedelivery } from '../../tracker-queue/redeliveries.js';
import { readDisplacedWrites } from '../../tracker-queue/displaced-writes.js';
import { readOwnerPause, writeOwnerPause } from '../../tracker-queue/owner-pause.js';
import { getWorkflowBoardService } from '../../workflow-board-service.js';
import { portalSettingsDir, portalStateDir } from '../../ops/portal-paths.js';
import { withFileLockSync, writeJsonAtomic } from '../../ops/file-lock.js';
import { runtimeFence } from '../../runtime-continuity/runtime-continuity.js';

/** Only one backend sharing a portal config runs this plugin (see PluginLoader). */
export const singleton = true;

let timer = null;
let running = false;
/** @type {Promise<void>|null} */
let polling = null;
let tickNow = null;
/** @type {ReturnType<typeof createTrackerQueue>|null} */
let activeQueue = null;
/** @type {{ since: number, message: string } | null} */
let authRequired = null;
/** @type {{ sourceId: string, owner: string, boardId: string | null } | null} */
let watching = null;
/** @type {{ at: number, error: string | null } | null} */
let lastPoll = null;
/** @type {{ at: number, taskIds: string[] } | null} */
let lastClaim = null;
/** @type {{ since: number, reason: string } | null} a runtime drain holds intake: no poll, no claim, no row write */
let intakePaused = null;
/** @type {{ since: number } | null} the owner's pause: running tasks go on, no ready row is claimed */
let ownerPause = null;
/** @type {string | null} */
let ownerPauseDir = null;
/** @type {{ reason: string, pinnedStateDir: string } | null} */
let refused = null;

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
 * What the workflow board shows about the queue: the auth state, what it watches, the last poll, the finished rows
 * that archiving leaves on the task tab, and the last writes
 * that hit another row (their earlier texts are in the app log only).
 * @returns {ReturnType<typeof queueAuthState> & { watching: typeof watching, lastPoll: typeof lastPoll, lastClaim: typeof lastClaim, ownerPause: typeof ownerPause,
 *   archive: import('../../tracker-queue/row-archive.js').ArchiveStatus | null,
 *   displacedWrites: import('../../tracker-queue/displaced-writes.js').DisplacedWrite[] }}
 */
export function queueStatus() {
  return {
    ...queueAuthState(),
    watching,
    lastPoll,
    lastClaim,
    intakePaused,
    ownerPause,
    refused,
    archive: activeQueue?.archiveStatus() ?? null,
    displacedWrites: readDisplacedWrites(path.join(portalStateDir(), 'tracker-queue')),
  };
}

function requireRunningQueue() {
  if (!running) throw new Error('No tracker queue runs in this backend, so the owner pause has nothing to hold. Enable the tracker-queue plugin and restart the portal.');
}

/**
 * The owner's pause: running tasks keep their claims and write their results, but no ready row is claimed. Saved in
 * the queue's state directory, so it holds through a restart or handover until resumed.
 * @returns {{ since: number }}
 */
export function pauseOwnerIntake() {
  requireRunningQueue();
  if (!ownerPause) {
    let pause = {
      since: Date.now(),
    };
    writeOwnerPause(ownerPauseDir, pause);
    ownerPause = pause;
  }
  return ownerPause;
}

/**
 * Clears the owner's pause and polls at once, so a ready row is claimed without a restart.
 * @returns {void}
 */
export function resumeOwnerIntake() {
  requireRunningQueue();
  writeOwnerPause(ownerPauseDir, null);
  ownerPause = null;
  tickNow?.();
}

/**
 * Undo one automatic move of a row to the history tab.
 * @param {string} taskId
 */
export function restoreArchivedRow(taskId) {
  requireRunningQueue();
  return activeQueue.restoreArchived(taskId);
}

/**
 * Hold tracker intake for a runtime drain: polls stop (no claim, no row write) until resumed or the process ends.
 * @param {string} reason
 */
export function pauseIntake(reason) {
  intakePaused = {
    since: Date.now(),
    reason,
  };
  return polling;
}

export function resumeIntake() {
  intakePaused = null;
  tickNow?.();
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
 * The installation id of the tracker queue, pinned beside the settings: the first backend that runs the queue
 * records its id and state directory, and every later backend of this machine reuses the id (a staged build
 * on the same state adopts its claims and journal). A backend with another state directory refuses to run the
 * queue: its separate journal would take the pinned installation's tasks again (a second card, a duplicate run).
 * @param {object} [options]
 * @param {string} [options.settingsDir]
 * @param {string} [options.stateDir]
 * @param {string} [options.configured] the installation id named in the plugin config
 * @param {NodeJS.ProcessEnv} [options.env]
 * @returns {{ installationId: string, refused: { reason: string, pinnedStateDir: string } | null }}
 */
export function pinnedInstallation({ settingsDir = portalSettingsDir(), stateDir = portalStateDir(), configured, env = process.env } = {}) {
  let file = path.join(settingsDir, 'tracker-queue', 'installation.json');
  return withFileLockSync(`${file}.lock`, () => {
    let pin = null;
    try {
      pin = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (!pin) {
      pin = {
        installationId: configured || defaultInstallationId(env),
        stateDir: path.resolve(stateDir),
        pinnedAt: Date.now(),
      };
      writeJsonAtomic(file, pin);
    }
    let installationId = configured || pin.installationId;
    if (path.resolve(stateDir) !== pin.stateDir) {
      return {
        installationId,
        refused: {
          reason: 'state_dir_mismatch',
          pinnedStateDir: pin.stateDir,
        },
      };
    }
    return {
      installationId,
      refused: null,
    };
  });
}

/**
 * Why this backend may not write to the tracker: the queue is pinned to another state directory. Only reads the pin,
 * so it also answers where the queue is off or never ran.
 * @param {{settingsDir?: string, stateDir?: string}} [options]
 * @returns {{pinnedStateDir: string}|null}
 */
export function installationRefusal({ settingsDir = portalSettingsDir(), stateDir = portalStateDir() } = {}) {
  let file = path.join(settingsDir, 'tracker-queue', 'installation.json');
  if (!fs.existsSync(file)) return null;
  let pin = JSON.parse(fs.readFileSync(file, 'utf8'));
  return path.resolve(stateDir) === pin.stateDir ? null : { pinnedStateDir: pin.stateDir };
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
 * `allowedProjectRoots`, `inputFields`, `statusEvents`, `coalesceMs`, `artifacts` ({ column, documents }).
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
  let onAlert = alert => portalAPI.mcpProxy?.pluginLoader?.dispatchAlert(alert);
  let installation = pinnedInstallation({
    configured: config.installationId,
  });
  if (installation.refused) {
    refused = installation.refused;
    onAlert({
      type: 'tracker',
      reason: 'installation_state_mismatch',
      message: `The tracker queue of installation ${installation.installationId} keeps its journal in ${refused.pinnedStateDir}; this backend uses another state directory and does not take tracker tasks.`,
    });
    console.error(`[tracker-queue] not started: installation ${installation.installationId} is pinned to ${refused.pinnedStateDir}`);
    return;
  }
  let queueStateDir = path.join(portalStateDir(), 'tracker-queue');
  ownerPauseDir = queueStateDir;
  ownerPause = readOwnerPause(queueStateDir);
  let source = createTaskSource(config.source, {
    services: scope?.services ?? portalAPI.services,
  });
  let dispatcher = createBoardDispatcher({
    service: getWorkflowBoardService(portalAPI.mcpProxy ?? null),
    boardId: config.boardId,
    columnId: config.columnId,
    sourceId: source.id,
    owner: config.workerId,
    autoRun: config.autoRun,
    contextFields: config.contextFields,
    inputFields: queueInputFields(config),
    stageField: config.fields?.stage,
    cardFields: config.cardFields,
    allowedProjectRoots: config.allowedProjectRoots,
    onAlert,
  });
  let queue = createTrackerQueue({
    ...config,
    source,
    dispatcher,
    installationId: installation.installationId,
    stateDir: queueStateDir,
    fence: runtimeFence(),
    // A poll still in flight when the plugin stops outlives the pauses destroy() clears; it takes and starts nothing more.
    claimsHeld: () => !running || ownerPause !== null || intakePaused !== null,
    startsHeld: () => !running || intakePaused !== null,
    onAlert,
  });

  let poll = async () => {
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
    }
  };
  let tick = () => {
    if (polling || intakePaused) return polling ?? Promise.resolve();
    polling = poll().finally(() => { polling = null; });
    return polling;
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
  registerRedelivery(source.id, args => queue.redeliver(args));
  activeQueue = queue;
  running = true;
  watching = {
    sourceId: source.id,
    owner: queue.owner,
    boardId: config.boardId ?? null,
  };
  tick().then(schedule);
  console.error(`[tracker-queue] watching ${source.id} as ${queue.owner}`);
}

/**
 * Stops the queue and forgets its runtime state; the owner's saved pause stays on disk for the next start.
 * @returns {Promise<void>}
 */
export async function destroy() {
  if (watching) {
    unregisterAmendment(watching.sourceId);
    unregisterRedelivery(watching.sourceId);
  }
  running = false;
  if (timer) clearTimeout(timer);
  timer = null;
  tickNow = null;
  activeQueue = null;
  authRequired = null;
  watching = null;
  lastPoll = null;
  lastClaim = null;
  intakePaused = null;
  ownerPause = null;
  ownerPauseDir = null;
  refused = null;
}

export default {
  singleton,
  runsHere,
  init,
  destroy,
};
