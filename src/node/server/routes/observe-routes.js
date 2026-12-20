import { getStateGraph } from '../../state-graph.js';
import { createObserveService } from '../../observe/observe-service.js';
import { ObserveError } from '../../observe/errors.js';
import { streamObserve } from '../../observe/stream.js';
import { localPageRefusal, localPageWriteRefusal } from '../network-auth.js';
import { derivePrincipal } from '../principal.js';
import { json, parseBody } from './http.js';

/**
 * The diagnostic surface is restricted to the private local owner.
 * @param {{graph?: object, stateGraph?: object, proxyManager?: object, projectRoot?: string}} ctx
 * @returns {Record<string, Function>}
 */
export function createObserveRoutes(ctx = {}) {
  let service;
  let graph = () => ctx.graph ?? ctx.stateGraph ?? ctx.proxyManager?.stateGraph ?? getStateGraph();
  let resolve = () => service ??= createObserveService({
    graph: graph(), proxyManager: ctx.proxyManager, projectRoot: ctx.projectRoot,
  });

  function fail(res, error) {
    if (res.writableEnded) return;
    if (error instanceof ObserveError) {
      json(res, { ok: false, error: error.message, code: error.code }, error.status);
    } else if (error instanceof SyntaxError) {
      json(res, { ok: false, error: 'Invalid JSON.', code: 'invalid_request' }, 400);
    } else {
      json(res, { ok: false, error: 'Diagnostic operation unavailable.', code: 'unavailable' }, 500);
    }
  }

  function owner(req, res, write) {
    let refusal = write ? localPageWriteRefusal(req) : localPageRefusal(req);
    if (!refusal) return true;
    json(res, { ok: false, error: 'Private owner session required.', code: 'forbidden' }, 403);
    return false;
  }

  function change(handler) {
    return async (req, res) => {
      if (!owner(req, res, true)) return;
      try {
        let body = await parseBody(req, 8192);
        let principal = derivePrincipal({ channel: 'loopback' });
        json(res, { ok: true, ...await handler(resolve(), body, principal) });
      } catch (error) {
        fail(res, error);
      }
    };
  }

  return {
    'GET /api/observe': (req, res) => {
      if (!owner(req, res, false)) return;
      try {
        json(res, { ok: true, ...resolve().status() });
      } catch (error) {
        fail(res, error);
      }
    },
    'GET /api/observe/events': (req, res) => {
      if (!owner(req, res, false)) return;
      try {
        let id = new URL(req.url, 'http://localhost').searchParams.get('sessionId');
        streamObserve(graph(), resolve(), id, res);
      } catch (error) {
        fail(res, error);
      }
    },
    'POST /api/observe/session': change((service, body) => ({ session: service.start(body) })),
    'POST /api/observe/stop': change((service, body) => ({ session: service.stop(body?.sessionId) })),
    'POST /api/observe/resume': change((service, body) => ({ session: service.resume(body?.sessionId) })),
    'POST /api/observe/inspect': change(async (service, body) => ({ observation: await service.inspect(body) })),
    'POST /api/observe/improve': change((service, body, principal) => service.improve(body, principal)),
  };
}
