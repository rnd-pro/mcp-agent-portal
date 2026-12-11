import { getCredentials, getStatus, storeCredential } from '../../plugins/model-pool/index.js';
import { isLocalRequest, localPageWriteRefusal } from '../network-auth.js';
import { json, parseBody } from './http.js';

const CREDENTIAL_ERROR_STATUS = {
  invalid_service: 400,
  invalid_value: 400,
  unknown_reference: 404,
  unsupported: 501,
  unsupported_account: 409,
  disabled: 409,
  gateway_unavailable: 503,
};

/**
 * Model pool provider status and credentials: gateway mode, token source and credential references (never a
 * value), route admission and budgets. Loopback only: it describes this machine's providers.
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

    'GET /api/model-pool/credentials': async (req, res) => {
      if (!isLocalRequest(req)) {
        json(res, {
          error: 'loopback client required',
        }, 403);
        return;
      }
      try {
        json(res, await getCredentials());
      } catch (error) {
        json(res, {
          error: error.message,
        }, 500);
      }
    },

    'POST /api/model-pool/credentials': async (req, res) => {
      let refusal = localPageWriteRefusal(req);
      if (refusal) {
        json(res, {
          error: refusal,
        }, 403);
        return;
      }
      try {
        let body = await parseBody(req, 16 * 1024);
        json(res, await storeCredential({
          keychain: String(body?.keychain ?? ''),
          key: String(body?.key ?? ''),
        }));
      } catch (error) {
        let status = CREDENTIAL_ERROR_STATUS[error.code] ?? 500;
        json(res, {
          error: status === 500 ? 'the key was not stored' : error.message,
          code: error.code ?? null,
        }, status);
      }
    },
  };
}
