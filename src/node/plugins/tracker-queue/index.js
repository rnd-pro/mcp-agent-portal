import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { createBoardDispatcher } from '../../tracker-queue/board-dispatcher.js';
import { createTaskSource } from '../../tracker-queue/task-sources.js';
import '../../tracker-queue/google-sheets-source.js';
import { createTrackerQueue } from '../../tracker-queue/tracker-queue.js';
import { getWorkflowBoardService } from '../../workflow-board-service.js';
import { portalStateDir } from '../../ops/portal-paths.js';

/** Only one backend sharing a portal config runs this plugin (see PluginLoader). */
export const singleton = true;

let timer = null;
let polling = false;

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
 * `eligibleStatuses`, `claimedPatch`, `donePatch`, `failedPatch`, `dateFormat`, `notifications`, `concurrency`,
 * `leaseTtlMs`, `settleMs`, `maxWriteLagMs`, `pollIntervalMs`, `boardId`, `columnId`, `autoRun`.
 * @param {{ mcpProxy?: object }} portalAPI
 * @param {object} config
 */
export async function init(portalAPI, config) {
  if (!config.workerId || !config.source) {
    console.error('[tracker-queue] workerId and source are required; the queue is off.');
    return;
  }
  let source = createTaskSource(config.source);
  let onAlert = alert => portalAPI.mcpProxy?.pluginLoader?.dispatchAlert(alert);
  let dispatcher = createBoardDispatcher({
    service: getWorkflowBoardService(portalAPI.mcpProxy ?? null),
    boardId: config.boardId,
    columnId: config.columnId,
    sourceId: source.id,
    autoRun: config.autoRun,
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
      for (let item of result.claimed) {
        console.error(`[tracker-queue] ${queue.owner} took task ${item.taskId} as ${item.sessionId}`);
      }
    } catch (error) {
      console.error('[tracker-queue] poll failed:', error.message);
    } finally {
      polling = false;
    }
  };
  timer = setInterval(tick, config.pollIntervalMs ?? 60_000);
  timer.unref?.();
  tick();
  console.error(`[tracker-queue] watching ${source.id} as ${queue.owner}`);
}

export async function destroy() {
  if (timer) clearInterval(timer);
  timer = null;
}

export default {
  singleton,
  runsHere,
  init,
  destroy,
};
