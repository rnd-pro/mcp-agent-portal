// HTTP routes of workflow capability routing (the capabilities card of the resource editor): the policy with its
// catalog and preview, a draft preview, a validated save with a revision guard, fresh availability checks
// and the read-only invocation records Agent Pool writes beside its ledger.
import { getStateGraph } from '../../state-graph.js';
import { json, parseBody } from './http.js';
import {
  capabilityCatalog,
  capabilityRevision,
  previewCapabilities,
  readCapabilityDocument,
  saveCapabilityDocument,
} from '../../resource-policy/capability-route.js';
import { checkAvailability } from '../../../../packages/agent-pool-mcp/src/capabilities/availability.js';
import { resolveCapabilityPolicy } from '../../../../packages/agent-pool-mcp/src/capabilities/policy.js';
import { listRecords, readRecord, recordsDir } from '../../../../packages/agent-pool-mcp/src/capabilities/records.js';
import { getSlotLedger } from '../../../../packages/agent-pool-mcp/src/runner/slot-ledger.js';

const MAX_RECORDS = 200;

/**
 * @param {object} [ctx]
 * @param {() => string} [ctx.ledgerDir] Agent Pool's ledger directory (tests)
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
