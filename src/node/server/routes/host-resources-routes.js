import { readHostProfiles, saveHostProfiles } from '../../resource-policy/host-profiles.js';
import { json, parseBody } from './http.js';

/**
 * Operation profiles of the resource editor (`agentPortal.hostResources.profiles`).
 * @returns {Record<string, (req: any, res: any) => void | Promise<void>>}
 */
export function createHostResourcesRoutes() {
  return {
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
