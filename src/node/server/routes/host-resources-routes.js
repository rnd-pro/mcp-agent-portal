import { readHostProfiles, saveHostBudget, saveHostProfiles } from '../../resource-policy/host-profiles.js';
import { json, parseBody } from './http.js';
import { notifyHostSettings } from '../../host-feed.js';

/**
 * Operation profiles of the resource editor (`agentPortal.hostResources.profiles`).
 * @returns {Record<string, (req: any, res: any) => void | Promise<void>>}
 */
export function createHostResourcesRoutes() {
  return {
    'POST /api/settings/host-budget': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = saveHostBudget(body?.percent);
        notifyHostSettings();
        json(res, result);
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'GET /api/settings/host-resources': (_req, res) => {
      try {
        json(res, readHostProfiles());
      } catch (err) {
        json(res, { error: err.message }, 500);
      }
    },

    'POST /api/settings/host-resources': async (req, res) => {
      try {
        let saved = saveHostProfiles(await parseBody(req));
        if (!saved.ok) {
          json(res, {
            error: saved.errors.join(' '),
            errors: saved.errors,
            revision: saved.revision ?? null,
          }, saved.status);
          return;
        }
        notifyHostSettings();
        json(res, {
          ok: true,
          revision: saved.revision,
        });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },
  };
}
