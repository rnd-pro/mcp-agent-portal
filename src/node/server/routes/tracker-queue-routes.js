import {
  defaultInstallationId,
  pauseOwnerIntake,
  queueStatus,
  resumeOwnerIntake,
} from '../../plugins/tracker-queue/index.js';
import { isLocalRequest, localPageRefusal } from '../network-auth.js';
import { json } from './http.js';

function queueSnapshot() {
  return {
    installationId: defaultInstallationId(),
    queue: queueStatus(),
  };
}

/**
 * The owner's pause or resume of tracker intake: the portal's own page on this machine only, and only where a queue runs.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {() => unknown} change
 */
function ownerIntakeRoute(req, res, change) {
  let refusal = localPageRefusal(req);
  if (refusal) {
    json(res, {
      error: refusal,
    }, 403);
    return;
  }
  if (!queueStatus().running) {
    json(res, {
      error: 'No tracker queue runs in this backend; enable the tracker-queue plugin and restart the portal.',
    }, 409);
    return;
  }
  change();
  json(res, queueSnapshot());
}

/**
 * The tracker queue's state in this backend, shown on the workflow board; its Google sign-in lives in the Google Workspace settings
 * (`/api/google-workspace/*`). The owner's pause and resume are POST routes; no agent tool exposes them.
 * @returns {Record<string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void>}
 */
export function createTrackerQueueRoutes() {
  return {
    'GET /api/tracker-queue/status': (req, res) => {
      if (!isLocalRequest(req)) {
        json(res, {
          error: 'loopback client required',
        }, 403);
        return;
      }
      json(res, queueSnapshot());
    },
    'POST /api/tracker-queue/pause': (req, res) => ownerIntakeRoute(req, res, pauseOwnerIntake),
    'POST /api/tracker-queue/resume': (req, res) => ownerIntakeRoute(req, res, resumeOwnerIntake),
  };
}
