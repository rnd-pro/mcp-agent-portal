import { createGoogleOAuth } from '../../tracker-queue/google-auth.js';
import { defaultInstallationId, queueAuthState, signedIn } from '../../plugins/tracker-queue/index.js';
import { isLocalRequest } from '../network-auth.js';
import { json } from './http.js';

let pendingAuthorization = null;
let lastAuthorizationError = null;

// Google sign-in is for the person at this machine: loopback only, and never from another site's page.
function allowed(req) {
  if (!isLocalRequest(req)) return false;
  let origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function deny(res) {
  json(res, {
    error: 'local portal page or loopback client required',
  }, 403);
}

function googleStatus() {
  return {
    ...createGoogleOAuth().status(),
    installationId: defaultInstallationId(),
    authorizing: Boolean(pendingAuthorization),
    lastError: lastAuthorizationError,
    queue: queueAuthState(),
  };
}

/**
 * Google sign-in for the tracker queue's Google Sheets source. The token lands in this backend's state folder.
 * @returns {Record<string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void | Promise<void>>}
 */
export function createTrackerQueueRoutes() {
  return {
    'GET /api/tracker-queue/google/status': (req, res) => {
      if (!allowed(req)) return deny(res);
      json(res, googleStatus());
    },
    'POST /api/tracker-queue/google/authorize': async (req, res) => {
      if (!allowed(req)) return deny(res);
      if (pendingAuthorization) {
        json(res, {
          url: pendingAuthorization.url,
          authorizing: true,
        });
        return;
      }
      try {
        let started = await createGoogleOAuth().startAuthorization();
        pendingAuthorization = started;
        lastAuthorizationError = null;
        started.completion
          .then(({ account }) => {
            console.error(`[tracker-queue] Google access granted for ${account ?? 'an account without email'}`);
            signedIn();
          })
          .catch((error) => {
            lastAuthorizationError = error.message;
          })
          .finally(() => {
            pendingAuthorization = null;
          });
        json(res, {
          url: started.url,
          authorizing: true,
        });
      } catch (error) {
        json(res, {
          error: error.message,
        }, error.code === 'google_auth_required' ? 409 : 500);
      }
    },
    'POST /api/tracker-queue/google/sign-out': async (req, res) => {
      if (!allowed(req)) return deny(res);
      await createGoogleOAuth().signOut();
      json(res, googleStatus());
    },
  };
}
