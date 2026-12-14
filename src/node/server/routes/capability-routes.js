// HTTP routes of workflow capability routing (the capabilities card of the resource editor): the policy with its
// catalog and preview (routes and role grants), a draft preview, a validated save with a revision guard, fresh
// availability checks, the read-only invocation records Agent Pool writes beside its ledger, and the
// capability requests with their human decision. Who decides comes from the server: a request carrying a
// task secret decides as that task's agent (never its own request), a loopback or authorized session as a
// named human; anything else is refused.
import { getStateGraph } from '../../state-graph.js';
import { isLocalRequest } from '../network-auth.js';
import { resolveVerifiedBinding } from '../agent-identity-resolver.js';
import { json, parseBody } from './http.js';
import { requestView } from '../../resource-policy/capability-hub.js';
import {
  capabilityCatalog,
  capabilityRevision,
  previewCapabilities,
  readCapabilityDocument,
  saveCapabilityDocument,
} from '../../resource-policy/capability-route.js';
import { checkAvailability } from '../../../../packages/agent-pool-mcp/src/capabilities/availability.js';
import { resolveCapabilityPolicy } from '../../../../packages/agent-pool-mcp/src/capabilities/policy.js';
import { capabilityGrantOf } from '../../../../packages/agent-pool-mcp/src/capabilities/grant.js';
import { listRecords, readRecord, recordsDir } from '../../../../packages/agent-pool-mcp/src/capabilities/records.js';
import { decideRequest, listRequests, requestsDir } from '../../../../packages/agent-pool-mcp/src/capabilities/requests.js';
import { taskScopeOf } from '../../../../packages/agent-pool-mcp/src/runner/agent-access.js';
import { getSlotLedger } from '../../../../packages/agent-pool-mcp/src/runner/slot-ledger.js';

const MAX_RECORDS = 200;
const TASK_SECRET_HEADER = 'x-agent-portal-task-secret';

/**
 * The decider of a request from the server's view of the HTTP caller, or null when it may not decide.
 * @param {object} req
 * @param {string} name the person's name from the body (a human decision only)
 * @param {object} ctx
 */
function deciderOf(req, name, ctx) {
  let secret = req.headers?.[TASK_SECRET_HEADER];
  if (secret) {
    let binding = resolveVerifiedBinding(String(secret));
    let scope = binding ? taskScopeOf(binding.scope) : null;
    return {
      kind: 'agent',
      taskId: binding?.taskId ?? null,
      grant: scope ? capabilityGrantOf(scope.capabilities, { readOnly: scope.readOnly === true }) : null,
    };
  }
  if (isLocalRequest(req) || ctx.networkAuth?.isAuthorized?.(req)) {
    return {
      kind: 'human',
      name,
    };
  }
  return null;
}

/**
 * @param {object} [ctx]
 * @param {() => string} [ctx.ledgerDir] Agent Pool's ledger directory (tests)
 * @param {{isAuthorized?: (req: any) => boolean}} [ctx.networkAuth] signed-in network sessions
 * @returns {Record<string, (req: any, res: any) => void | Promise<void>>}
 */
export function createCapabilityRoutes(ctx = {}) {
  let ledgerDir = ctx.ledgerDir ?? (() => getSlotLedger().dir);
  return {
    'GET /api/settings/capabilities': async (_req, res) => {
      try {
        let document = readCapabilityDocument();
        let projects = Object.entries(getStateGraph().get('projects') || {})
          .filter(([, project]) => project && typeof project === 'object')
          .map(([id, project]) => ({
            id,
            name: project.name || id,
          }));
        json(res, {
          revision: capabilityRevision(document),
          document,
          catalog: capabilityCatalog(document),
          preview: await previewCapabilities({}, document),
          projects,
        });
      } catch (err) {
        json(res, { error: err.message }, 500);
      }
    },

    'POST /api/settings/capabilities/preview': async (req, res) => {
      try {
        let { context = {}, document } = await parseBody(req);
        json(res, await previewCapabilities(context, document === undefined ? readCapabilityDocument() : document));
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/settings/capabilities': async (req, res) => {
      try {
        let saved = saveCapabilityDocument(await parseBody(req));
        if (!saved.ok) {
          json(res, { error: saved.errors.join(' '), errors: saved.errors, revision: saved.revision }, saved.status);
          return;
        }
        json(res, { ok: true, revision: saved.revision });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'GET /api/capabilities/availability': async (_req, res) => {
      try {
        json(res, {
          checkedAt: new Date().toISOString(),
          resources: await checkAvailability(resolveCapabilityPolicy(readCapabilityDocument()), { fresh: true }),
        });
      } catch (err) {
        json(res, { error: err.message }, 500);
      }
    },

    'GET /api/capabilities/requests': (req, res) => {
      let url = new URL(req.url, 'http://localhost');
      json(res, {
        requests: listRequests(requestsDir(ledgerDir()), {
          taskId: url.searchParams.get('task'),
          state: url.searchParams.get('state'),
          limit: Math.min(MAX_RECORDS, Math.max(1, Number(url.searchParams.get('limit')) || 50)),
        }).map(requestView),
      });
    },

    'POST /api/capabilities/requests/decide': async (req, res) => {
      try {
        let body = await parseBody(req);
        let decider = deciderOf(req, String(body.decidedBy ?? ''), ctx);
        if (!decider) {
          json(res, { error: 'Only a local or signed-in person, or an agent with its task secret, may decide a request.' }, 403);
          return;
        }
        let result = decideRequest(requestsDir(ledgerDir()), String(body.id ?? ''), {
          policy: resolveCapabilityPolicy(readCapabilityDocument()),
          decision: body.decision,
          decider,
          note: String(body.note ?? ''),
        });
        let status = result.ok ? 200 : result.code === 'not_found' ? 404 : 409;
        json(res, {
          ok: result.ok,
          ...('code' in result ? {
            code: result.code,
            error: result.message,
          } : {}),
          request: result.request ? requestView(result.request) : null,
        }, status);
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'GET /api/capabilities/invocations': (req, res) => {
      let url = new URL(req.url, 'http://localhost');
      let dir = recordsDir(ledgerDir());
      let id = url.searchParams.get('id');
      if (id) {
        let record = readRecord(dir, id);
        json(res, record ? { record } : { error: 'No such invocation' }, record ? 200 : 404);
        return;
      }
      let limit = Math.min(MAX_RECORDS, Math.max(1, Number(url.searchParams.get('limit')) || 50));
      json(res, {
        records: listRecords(dir, {
          limit,
          taskId: url.searchParams.get('task'),
          capability: url.searchParams.get('capability'),
        }),
      });
    },
  };
}
