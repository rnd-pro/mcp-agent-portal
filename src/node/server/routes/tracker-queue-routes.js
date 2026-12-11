import { defaultInstallationId, queueStatus } from '../../plugins/tracker-queue/index.js';
import { isLocalRequest } from '../network-auth.js';
import { json } from './http.js';

/**
 * The tracker queue's state in this backend, shown on the workflow board; its Google sign-in lives in the Google Workspace settings
 * (`/api/google-workspace/*`).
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
      json(res, {
        installationId: defaultInstallationId(),
        queue: queueStatus(),
      });
    },
  };
}
