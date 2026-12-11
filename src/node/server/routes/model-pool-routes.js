import { getStatus } from '../../plugins/model-pool/index.js';
import { isLocalRequest } from '../network-auth.js';
import { json } from './http.js';

/**
 * Model pool provider status: gateway mode, token source (never the value), route admission and budgets.
 * Loopback only: it describes this machine's providers.
 * @returns {Record<string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>>}
 */
export function createModelPoolRoutes() {
  return {
    'GET /api/model-pool/status': async (req, res) => {
      if (!isLocalRequest(req)) {
        json(res, {
          error: 'loopback client required',
        }, 403);
        return;
      }
      try {
        json(res, await getStatus());
      } catch (error) {
        json(res, {
          error: error.message,
        }, 500);
      }
    },
  };
}
