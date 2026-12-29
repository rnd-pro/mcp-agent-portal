import {
  resolveAgentPoolIdentity,
  runtimeContinuity,
  runtimeIdentity,
} from '../../runtime-continuity/runtime-continuity.js';
import { json, parseBody } from './http.js';
import { createDesktopRuntimeRoutes } from './desktop-runtime-routes.js';

const DEFAULT_DRAIN_DEADLINE_MS = 60_000;

/**
 * Runtime continuity: the build identity and generation, the health report the activator gates on, the
 * activations, and a drain the owner can start and release. Activation itself goes through the card's owner
 * controls (permission, revision and dedup checks).
 * @returns {Record<string, (req: any, res: any) => void | Promise<void>>}
 */
export function createRuntimeContinuityRoutes() {
  return {
    ...createDesktopRuntimeRoutes(),
    'GET /api/runtime/continuity': async (_req, res) => {
      let service = runtimeContinuity();
      if (!service) {
        let {
          commit,
          version,
          stateSchema,
          generation,
          activationId,
          process: processIdentity,
        } = runtimeIdentity();
        json(res, {
          identity: {
            commit,
            version,
            agentPool: resolveAgentPoolIdentity(null),
            stateSchema,
            generation,
            activationId,
            process: processIdentity,
          },
          health: {
            ok: false,
            checks: [],
          },
        });
        return;
      }
      json(res, {
        ...service.status(),
        health: await service.health(),
      });
    },

    'POST /api/runtime/continuity/drain': async (req, res) => {
      let service = runtimeContinuity();
      if (!service) {
        json(res, { error: 'Runtime continuity is not running in this process.' }, 409);
        return;
      }
      try {
        let body = await parseBody(req);
        let at = Date.now();
        let record = await service.drain.drain({
          drainId: `drain-${at.toString(36)}`,
          reason: 'The owner drained the runtime: stop at the next safe checkpoint.',
          deadlineMs: Number(body?.deadlineMs) > 0 ? Number(body.deadlineMs) : DEFAULT_DRAIN_DEADLINE_MS,
          generation: runtimeIdentity().generation,
        });
        json(res, { ok: true, drain: record });
      } catch (error) {
        json(res, { error: error.message }, 409);
      }
    },

    'POST /api/runtime/continuity/release': async (req, res) => {
      let service = runtimeContinuity();
      await service?.drain.release();
      json(res, { ok: true });
    },
  };
}
