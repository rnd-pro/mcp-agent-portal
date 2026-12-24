import {
  defaultInstallationId,
  pauseOwnerIntake,
  queueStatus,
  restoreArchivedRow,
  resumeOwnerIntake,
} from '../../plugins/tracker-queue/index.js';
import { hasPageHeaders, isLocalRequest, localPageRefusal, localPageWriteRefusal } from '../network-auth.js';
import { json, parseBody } from './http.js';

function queueSnapshot() {
  return {
    installationId: defaultInstallationId(),
    queue: queueStatus(),
  };
}

function refused(res, refusal) {
  if (refusal) {
    json(res, {
      error: refusal,
    }, 403);
    return true;
  }
  if (queueStatus().running) return false;
  json(res, {
    error: 'No tracker queue runs in this backend; enable the tracker-queue plugin and restart the portal.',
  }, 409);
  return true;
}

/**
 * The owner's pause or resume of tracker intake: the portal's own page on this machine only, and only where a queue runs.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {() => unknown} change
 */
function ownerIntakeRoute(req, res, change) {
  if (refused(res, localPageRefusal(req))) return;
  change();
  json(res, queueSnapshot());
}

/**
 * Brings the row of `taskId` back from the history tab. Only a page of the portal on this machine may ask.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
async function restoreRoute(req, res) {
  if (refused(res, localPageWriteRefusal(req) ?? (hasPageHeaders(req) ? null : 'portal page required'))) return;
  try {
    let { taskId } = await parseBody(req);
    let result = await restoreArchivedRow(String(taskId ?? ''));
    json(res, result, result.ok ? 200 : 409);
  } catch (error) {
    json(res, {
      error: error.message,
    }, 502);
  }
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
    'POST /api/tracker-queue/restore': restoreRoute,
  };
}
