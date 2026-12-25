import { listCapacityWaits } from '../capacity-wait-list.js';
import { listRuntimeStatuses } from '../ops/runtime.js';
import { createDevPlaneStatus } from '../dev-plane/status.js';
import { OperationLedger } from '../../../packages/agent-pool-mcp/src/operations/operation-ledger.js';
import { hostResourcesSnapshot } from '../../../packages/agent-pool-mcp/src/operations/snapshot.js';
import { availableModes } from '../../../packages/agent-pool-mcp/src/isolation/isolation-modes.js';
import { ISOLATION_ENV, isIsolationMode } from '../../../packages/agent-pool-mcp/src/isolation/path-guard.js';

const HOST_HISTORY_LIMIT = 20;
// The view reconciles the ledger (crashed holders, ended orphans) at most this often.
const RECONCILE_EVERY_MS = 5000;
const DAY_MS = 24 * 60 * 60_000;

/** JSON response helper */
function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

/**
 * @param {Map<unknown, unknown>|Set<unknown>|undefined} collection
 * @returns {number}
 */
function collectionSize(collection) {
  return collection?.size || 0;
}

/**
 * @param {any} proxyManager
 * @returns {Array<any>}
 */
function getInstances(proxyManager) {
  if (typeof proxyManager?.getInstances !== 'function') return [];
  try {
    let instances = proxyManager.getInstances();
    return Array.isArray(instances) ? instances : [];
  } catch {
    return [];
  }
}

/**
 * @param {any} proxyManager
 * @returns {Record<string, any>}
 */
function getHealthStatus(proxyManager) {
  if (typeof proxyManager?.getHealthStatus !== 'function') return {};
  try {
    let status = proxyManager.getHealthStatus();
    return status && typeof status === 'object' ? status : {};
  } catch {
    return {};
  }
}

/**
 * One reader shared by the HTTP routes and the subscribed host view.
 * @param {{ proxyManager: any, projectRoot: string, env?: NodeJS.ProcessEnv, config?: object, operations?: OperationLedger, stateGraph?: () => object }} ctx
 * @returns {Record<string, Function>}
 */
export function createRuntimeReader(ctx) {
  let { proxyManager, projectRoot, env = process.env, config = {} } = ctx;
  let operations = ctx.operations ?? null;
  let reconciledAt = 0;

  return {
    runtime() {
      let runtimeStatuses = listRuntimeStatuses({ projectRoot });
      let instances = getInstances(proxyManager);
      let health = getHealthStatus(proxyManager);
      let devPlane = createDevPlaneStatus({
        projectRoot,
        env,
        config,
        mcpServers: proxyManager?.servers,
        inactiveMcpServers: proxyManager?.inactiveServers,
      });

      return {
        ok: true,
        server: {
          pid: process.pid,
          uptime: process.uptime(),
          agents: collectionSize(proxyManager?.servers),
          monitors: collectionSize(proxyManager?.monitors),
        },
        health,
        devPlane,
        runtimeStatuses,
        instances,
      };
    },

    async host() {
      operations ??= new OperationLedger();
      if (Date.now() - reconciledAt >= RECONCILE_EVERY_MS) {
        reconciledAt = Date.now();
        await operations.reconcile();
      }
      return {
        ok: true,
        ...hostResourcesSnapshot({
          operations,
          historyLimit: HOST_HISTORY_LIMIT,
        }),
        modes: availableModes(),
      };
    },

    async capacityWaits({ from, to }) {
      operations ??= new OperationLedger();
      return {
        ok: true,
        ...await listCapacityWaits({
          stateGraph: ctx.stateGraph(),
          operations,
          from,
          to,
        }),
      };
    },
  };
}

/**
 * @param {string|null} value epoch ms or an ISO time
 * @param {number} fallback
 * @returns {number} NaN for a wrong value
 */
function timeParam(value, fallback) {
  if (!value) return fallback;
  return /^\d+$/.test(value) ? Number(value) : Date.parse(value);
}

/**
 * @param {Parameters<typeof createRuntimeReader>[0]} ctx
 * @returns {Record<string, (req: any, res: any) => void>}
 */
export function createRuntimeRoutes(ctx) {
  let { proxyManager, projectRoot } = ctx;
  let reader = createRuntimeReader(ctx);
  return {
    'GET /api/runtime': (_req, res) => json(res, reader.runtime()),

    'GET /api/runtime/health': (_req, res) => {
      let runtimeStatuses = listRuntimeStatuses({ projectRoot });

      json(res, {
        ok: true,
        uptime: process.uptime(),
        agents: collectionSize(proxyManager?.servers),
        monitors: collectionSize(proxyManager?.monitors),
        runtimeStatusCount: runtimeStatuses.length,
      });
    },

    // Whether this Portal runs as an isolated run on a synthetic profile, and which isolation modes the host
    // offers. The shell marks a synthetic environment for as long as the page is open.
    'GET /api/runtime/environment': (_req, res) => {
      let synthetic = isIsolationMode(process.env, { execArgv: [], argv: [] });
      json(res, {
        ok: true,
        synthetic,
        runId: synthetic ? process.env[ISOLATION_ENV.runId] ?? null : null,
        modes: availableModes(),
      });
    },

    // The waits for capacity of a period (`from`, `to`: epoch ms or ISO; the last 24 hours by default).
    'GET /api/runtime/capacity-waits': async (req, res) => {
      let query = new URL(req.url, 'http://localhost').searchParams;
      let to = timeParam(query.get('to'), Date.now());
      let from = timeParam(query.get('from'), to - DAY_MS);
      if (!(from <= to)) {
        json(res, {
          ok: false,
          error: 'from and to must be epoch milliseconds or ISO times, from before to.',
        }, 400);
        return;
      }
      try {
        json(res, await reader.capacityWaits({
          from,
          to,
        }));
      } catch (error) {
        json(res, {
          ok: false,
          error: error.message,
        }, 500);
      }
    },

    'GET /api/runtime/host': async (_req, res) => {
      try {
        json(res, await reader.host());
      } catch (error) {
        json(res, {
          ok: false,
          error: error.message,
        }, 500);
      }
    },
  };
}
