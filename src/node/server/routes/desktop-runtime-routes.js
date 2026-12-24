import { portalStateDir } from '../../ops/portal-paths.js';
import { readHandover } from '../../runtime-continuity/desktop-recovery.js';
import { desktopUpdates } from '../../runtime-continuity/desktop-update-controller.js';
import { createDesktopUpdateMonitor } from '../../runtime-continuity/desktop-update-monitor.js';
import { runtimeContinuity, runtimeIdentity } from '../../runtime-continuity/runtime-continuity.js';
import { localPageWriteRefusal } from '../network-auth.js';
import { CAP, derivePrincipal, evaluateIntent } from '../principal.js';
import { json, parseBody } from './http.js';

/** @typedef {import('../../runtime-continuity/desktop-update-controller.js').DesktopUpdateController} DesktopUpdateController */

/** @type {Record<string, (updates: DesktopUpdateController, body: any) => object|Promise<object>>} */
const ACTIONS = {
  discover: async updates => ({ candidate: await updates.discover() }),
  'stage-development': async (updates, body) => ({ candidate: await updates.stageDevelopment(body) }),
  stage: async (updates, body) => ({ candidate: await updates.stage(body.source) }),
  defer: (updates, body) => updates.defer(body),
  status: (updates, body) => updates.status(body),
  plan: (updates, body) => updates.plan(body),
  start: (updates, body) => updates.start(body),
};

/**
 * @param {DesktopUpdateController} [updates]
 * @returns {Record<string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>>}
 */
export function createDesktopRuntimeRoutes(updates = desktopUpdates) {
  function route(action) {
    return async (req, res) => {
      let refusal = localPageWriteRefusal(req);
      let principal = derivePrincipal({ channel: 'loopback' });
      let permission = evaluateIntent({ type: 'runtime.activate' }, principal);
      if (refusal || !permission.ok || !principal.capabilities.includes(CAP.RUNTIME_ACTIVATE)) {
        json(res, { error: refusal || permission.reason || 'Owner permission required.' }, 403);
        return;
      }
      try {
        let body = await parseBody(req, 8192);
        if (!body || typeof body !== 'object') throw new Error('A JSON object is required.');
        json(res, await ACTIONS[action](updates, body));
      } catch (error) {
        json(res, { error: error.message }, 409);
      }
    };
  }

  async function desktopStatus(_req, res) {
    let service = runtimeContinuity();
    let identity = runtimeIdentity();
    let updates = service?.desktopUpdates
      ? service.desktopUpdates.status()
      : createDesktopUpdateMonitor({ stateDir: portalStateDir() }).status();
    let handover = null;
    if (service?.desktopHandover) {
      handover = service.desktopHandover();
    } else {
      try {
        let record = readHandover(portalStateDir());
        if (record) {
          let terminal = ['committed', 'rolled_back', 'cancelled'].includes(record.phase);
          let failure = record.detail || record.reason || record.phase === 'rolled_back';
          handover = {
            phase: record.phase,
            intakePausedAt: Number.isFinite(record.intakePausedAt) ? record.intakePausedAt : null,
            updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : null,
            intakePauseMs: Number.isFinite(record.intakePauseMs) ? record.intakePauseMs : null,
            outcome: terminal ? record.phase : null,
            failure: failure ? 'handover_failed' : null,
          };
        }
      } catch {
        handover = { phase: 'unavailable', outcome: null, failure: 'record_unavailable' };
      }
    }
    json(res, {
      identity: {
        commit: identity.commit,
        version: identity.version,
        stateSchema: identity.stateSchema,
        generation: identity.generation,
      },
      handover,
      ...updates,
    });
  }

  return {
    'GET /api/runtime/continuity/desktop': desktopStatus,
    'POST /api/runtime/continuity/desktop/discover': route('discover'),
    'POST /api/runtime/continuity/desktop/stage-development': route('stage-development'),
    'POST /api/runtime/continuity/desktop/stage': route('stage'),
    'POST /api/runtime/continuity/desktop/plan': route('plan'),
    'POST /api/runtime/continuity/desktop/defer': route('defer'),
    'POST /api/runtime/continuity/desktop/status': route('status'),
    'POST /api/runtime/continuity/desktop/start': route('start'),
  };
}
