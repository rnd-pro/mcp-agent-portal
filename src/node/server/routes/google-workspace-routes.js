import { updateConfig } from '../../config-store.js';
import { OAuthClientError } from '../../google-workspace/oauth-client-config.js';
import { normalizePermissions } from '../../google-workspace/permissions.js';
import { pluginServices } from '../../plugins/plugin-services.js';
import { GOOGLE_WORKSPACE_SERVICE } from '../../plugins/google-workspace/index.js';
import { queueAuthState, signedIn as queueSignedIn } from '../../plugins/tracker-queue/index.js';
import { isLocalRequest } from '../network-auth.js';
import { json, parseBody } from './http.js';

const CLIENT_JSON_MAX_BYTES = 64 * 1024;

let pendingAuthorization = null;
let lastAuthorizationError = null;

// The Google account belongs to the person at this machine: loopback only, and never from another site's page.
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

/**
 * @param {import('node:http').ServerResponse} res
 * @param {string} error
 * @param {number} status
 * @param {object} [extra]
 */
function fail(res, error, status, extra = {}) {
  json(res, {
    error,
    ...extra,
  }, status);
}

function workspace() {
  return pluginServices.get(GOOGLE_WORKSPACE_SERVICE) ?? null;
}

function status(service) {
  return {
    ...service.status(),
    authorizing: Boolean(pendingAuthorization),
    authorizationError: lastAuthorizationError,
    queue: queueAuthState(),
  };
}

/**
 * Wrap a handler: loopback and same-origin only, and the Google Workspace plugin must be running.
 * @param {(service: any, req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown} handler
 */
function route(handler) {
  return async (req, res) => {
    if (!allowed(req)) return fail(res, 'local portal page or loopback client required', 403);
    let service = workspace();
    if (!service) return fail(res, 'the google-workspace plugin is off', 503);
    try {
      await handler(service, req, res);
    } catch (error) {
      let status = error instanceof OAuthClientError ? 400 : error.code === 'google_auth_required' ? 409 : 500;
      fail(res, error.message, status, {
        code: error.code ?? null,
      });
    }
  };
}

/**
 * Settings of the Google Workspace integration: the OAuth client the user imports, the sign-in, and the
 * permissions of the task queue and of agents.
 * @returns {Record<string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void | Promise<void>>}
 */
export function createGoogleWorkspaceRoutes() {
  return {
    'GET /api/google-workspace/status': route((service, req, res) => {
      json(res, status(service));
    }),
    'POST /api/google-workspace/client': route(async (service, req, res) => {
      let body = await parseBody(req, CLIENT_JSON_MAX_BYTES);
      service.account.importClient({
        json: body.json,
        clientId: body.clientId,
        clientSecret: body.clientSecret,
      });
      service.signedIn();
      json(res, status(service));
    }),
    'DELETE /api/google-workspace/client': route(async (service, req, res) => {
      await service.account.removeClient();
      service.refreshAgentServers?.();
      json(res, status(service));
    }),
    'POST /api/google-workspace/authorize': route(async (service, req, res) => {
      if (!pendingAuthorization) {
        let started = await service.account.startAuthorization({
          scopes: service.requiredScopes(),
        });
        pendingAuthorization = started;
        lastAuthorizationError = null;
        started.completion
          .then(({ account }) => {
            console.error(`[google-workspace] Google access granted for ${account ?? 'an account without email'}`);
            service.signedIn();
            service.refreshAgentServers?.();
            queueSignedIn();
          })
          .catch((error) => {
            lastAuthorizationError = error.message;
          })
          .finally(() => {
            pendingAuthorization = null;
          });
      }
      json(res, {
        url: pendingAuthorization.url,
        authorizing: true,
      });
    }),
    'POST /api/google-workspace/sign-out': route(async (service, req, res) => {
      await service.account.signOut();
      service.refreshAgentServers?.();
      json(res, status(service));
    }),
    'PUT /api/google-workspace/permissions': route(async (service, req, res) => {
      let permissions = normalizePermissions((await parseBody(req)).permissions);
      updateConfig((config) => {
        config.plugins ??= {};
        config.plugins['google-workspace'] = {
          ...config.plugins['google-workspace'],
          permissions,
        };
      });
      service.setPermissions(permissions);
      service.refreshAgentServers?.();
      json(res, status(service));
    }),
  };
}
