// The capability door of the Portal's MCP hub: an in-process server (plugins/capabilities) whose tools let
// an agent discover and invoke the capabilities its task was granted at intake (capability-grant.js), and
// propose approval or reassignment requests that a human or a higher authority decides.
// The grant is never read from the agent's arguments: the hub passes the caller's route, which it resolved
// from the connection's per-task secret (agent-scope.js callerRoute), and the route carries the task scope
// with the grant that Agent Pool bound to that secret. Approvals decided since intake join the grant at
// each call. Every invocation goes through Agent Pool's invocation core (capabilities/invoke.js), which
// checks the grant before any lease or dispatch, records refusals with their reason, admits the call
// through the host's operation leases and returns artifact references.
import { AGENT_ROUTE_META } from '../google-workspace/agent-servers.js';
import { readConfig } from '../config-store.js';
import { journalOrLog } from '../server/caller-audit.js';
import { recordIdOf } from '../server/caller-actions.js';
import { getStateGraph } from '../state-graph.js';
import { grantIsolationOf, grantRows } from './capability-grant.js';
import { CAPABILITY_HUB_TOOLS, INVOKE_ARGUMENTS } from './capability-hub-tools.js';
import { artifactStore } from '../../../packages/agent-pool-mcp/src/capabilities/artifacts.js';
import { AGENT_RUN_SETTINGS, capabilityGrantOf, grantWithApprovals } from '../../../packages/agent-pool-mcp/src/capabilities/grant.js';
import { invokeCapability } from '../../../packages/agent-pool-mcp/src/capabilities/invoke.js';
import { resolveCapabilityPolicy } from '../../../packages/agent-pool-mcp/src/capabilities/policy.js';
import { approvalsFor, decideRequest, listRequests, proposeRequest, requestsDir } from '../../../packages/agent-pool-mcp/src/capabilities/requests.js';
import { getSlotLedger } from '../../../packages/agent-pool-mcp/src/runner/slot-ledger.js';

const DECISION_WORDS = Object.freeze(['approve', 'reject']);

/**
 * @param {unknown} value
 * @returns {string} the decision word, or 'invalid' when it is not one
 */
function decisionWordOf(value) {
  return DECISION_WORDS.includes(value) ? String(value) : 'invalid';
}

/**
 * The hub's own refusal codes are lowercase words; anything else is not written to the journal.
 * @param {unknown} code
 * @returns {string}
 */
function refusalCodeOf(code) {
  return typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? code : 'refused';
}

export { CAPABILITY_HUB_TOOLS } from './capability-hub-tools.js';
export const CAPABILITY_HUB_SERVER = 'capabilities';

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toolResult(value, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(value, null, 2),
      },
    ],
    structuredContent: value,
    ...(isError ? {
      isError: true,
    } : {}),
  };
}

/**
 * The caller's verified route and intake grant from the hub's `_meta`, never from the arguments.
 * @param {object} params
 */
function callerOf(params) {
  let route = params?._meta?.[AGENT_ROUTE_META] ?? null;
  let verified = route?.verified === true;
  return {
    route: verified ? route : null,
    grant: verified ? capabilityGrantOf(route.capabilities, { readOnly: route.readOnly === true }) : null,
  };
}

/**
 * Compact request facts for agents and the editor.
 * @param {object} request
 */
export function requestView(request) {
  return {
    id: request.id,
    kind: request.kind,
    state: request.state,
    capability: request.capability,
    toRole: request.toRole,
    taskId: request.taskId,
    role: request.role,
    reason: request.reason,
    requestedAt: request.requestedAt,
    decision: request.decision,
    refusals: request.refusals,
  };
}

/**
 * @param {object} [options]
 * @param {() => import('../../../packages/agent-pool-mcp/src/capabilities/policy.js').CapabilityPolicy} [options.readPolicy]
 * @param {() => object} [options.readPortalConfig] the config whose host resources give the isolation preview
 * @param {typeof invokeCapability} [options.invoke]
 * @param {object} [options.deps] invocation dependencies (operations ledger, artifact store) for tests
 */
export function createCapabilityHubServer({ readPolicy = null, readPortalConfig = readConfig, invoke = invokeCapability, deps = {} } = {}) {
  let artifacts = deps.artifacts ?? artifactStore();
  let policyOf = readPolicy ?? (() => resolveCapabilityPolicy(readPortalConfig().agentPortal?.capabilities));
  let requests = () => requestsDir(deps.operations?.dir ?? getSlotLedger().dir);

  // The intake grant with the approvals decided since, each under the current limits.
  function effectiveGrant(route, grant, policy) {
    if (!grant) return null;
    return grantWithApprovals(grant, policy, approvalsFor(requests(), route.taskId ?? null), grantIsolationOf(readPortalConfig()));
  }

  function listFor(params) {
    let { route, grant } = callerOf(params);
    if (!grant) {
      return {
        verified: Boolean(route),
        taskId: route?.taskId ?? null,
        capabilities: [],
        denied: [],
        requests: [],
        reason: route
          ? 'This task was started without a capability grant.'
          : 'No verified task on this connection: capabilities are granted per task at intake.',
      };
    }
    let policy = policyOf();
    let effective = effectiveGrant(route, grant, policy);
    let rows = grantRows(effective);
    return {
      verified: true,
      taskId: route.taskId ?? null,
      role: route.role ?? null,
      grant: grant.fingerprint,
      requested: effective.requested,
      capabilities: rows.filter(row => row.status === 'granted').map(row => ({
        name: row.capability,
        effect: effective.capabilities[row.capability].effect,
        description: policy.contracts[row.capability]?.description ?? null,
        input: policy.contracts[row.capability]?.input ?? null,
        source: row.source,
        resource: row.resource,
        resources: row.resources,
        maxCost: row.maxCost,
        pin: effective.capabilities[row.capability].pin,
        isolation: row.isolation,
      })),
      denied: effective.denied,
      decide: effective.decide,
      requests: listRequests(requests(), { taskId: route.taskId ?? null }).map(requestView),
    };
  }

  async function invokeFor(params) {
    let { route, grant } = callerOf(params);
    let args = isObject(params?.arguments) ? params.arguments : {};
    let run = {};
    for (let key of AGENT_RUN_SETTINGS) {
      if (args[key] !== undefined) run[key] = String(args[key]);
    }
    let policy = policyOf();
    let effective = effectiveGrant(route, grant, policy);
    let outcome = await invoke({
      capability: String(args.capability ?? ''),
      input: isObject(args.input) ? args.input : {},
      projectId: effective?.projectId ?? null,
      workflowId: effective?.workflowId ?? null,
      stepId: effective?.stepId ?? null,
      taskId: route?.taskId ?? null,
      requestId: args.request_id ? String(args.request_id) : null,
      run: Object.keys(run).length ? run : null,
      consumer: {
        role: route?.role ?? null,
        consultation: route?.stage === 'consult',
      },
      grant: effective,
      rejectedArguments: Object.keys(args).filter(key => !INVOKE_ARGUMENTS.includes(key)),
    }, {
      policy,
      ...deps,
    });
    return toolResult({
      ok: outcome.ok,
      state: outcome.state,
      invocation: outcome.invocation,
      capability: outcome.capability,
      artifacts: (outcome.artifacts ?? []).map(ref => ({
        ref,
        path: artifacts.pathOf(ref),
      })),
      result: outcome.result,
      duplicateOf: outcome.duplicateOf,
      error: outcome.error,
      route: outcome.route ? {
        resource: outcome.route.resource,
        cost: outcome.route.cost,
        pinned: outcome.route.pinned,
        sources: outcome.route.sources,
      } : null,
      timing: outcome.timing,
      grant: grant?.fingerprint ?? null,
    }, !outcome.ok);
  }

  function requestFor(params) {
    let { route, grant } = callerOf(params);
    let args = isObject(params?.arguments) ? params.arguments : {};
    let policy = policyOf();
    let result = proposeRequest(requests(), {
      policy,
      grant: effectiveGrant(route, grant, policy),
      taskId: route?.taskId ?? null,
      capability: String(args.capability ?? ''),
      kind: String(args.kind ?? ''),
      reason: String(args.reason ?? ''),
      toRole: args.to_role ? String(args.to_role) : null,
    });
    if (!result.ok) return toolResult(result, true);
    return toolResult({
      ok: true,
      existing: result.existing === true,
      request: requestView(result.request),
    });
  }

  function decideFor(params) {
    let { route, grant } = callerOf(params);
    let args = isObject(params?.arguments) ? params.arguments : {};
    let result = decideRequest(requests(), String(args.request_id ?? ''), {
      policy: policyOf(),
      decision: /** @type {any} */ (String(args.decision ?? '')),
      decider: {
        kind: 'agent',
        taskId: route?.taskId ?? null,
        grant,
      },
      note: String(args.note ?? ''),
    });
    journalOrLog(getStateGraph(), {
      caller: route ? {
        type: 'agent_run',
        name: grant?.role ?? 'agent',
        taskId: route.taskId ?? null,
        runId: route.runId ?? null,
      } : { type: 'unidentified', name: 'unidentified', taskId: null, runId: null },
      action: 'capability.decide',
      target: `request:${recordIdOf(args.request_id, '?')}`,
      result: result.ok ? 'accepted' : 'refused',
      reason: result.ok ? decisionWordOf(args.decision) : refusalCodeOf(result.code),
    });
    return toolResult({
      ok: result.ok,
      ...('code' in result ? {
        code: result.code,
        message: result.message,
      } : {}),
      request: result.request ? requestView(result.request) : null,
    }, !result.ok);
  }

  /** @type {Record<string, (params: object) => Promise<object>|object>} */
  let tools = {
    capability_list: params => toolResult(listFor(params)),
    capability_invoke: invokeFor,
    capability_request: requestFor,
    capability_decide: decideFor,
  };

  /** @type {Record<string, (params: object) => Promise<object>>} */
  let methods = {
    async initialize() {
      return {
        protocolVersion: '2025-06-18',
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: CAPABILITY_HUB_SERVER,
          version: '1',
        },
      };
    },
    async 'tools/list'() {
      return {
        tools: CAPABILITY_HUB_TOOLS,
      };
    },
    async 'tools/call'(params) {
      let name = String(params?.name ?? '');
      if (!Object.hasOwn(tools, name)) throw new Error(`Unknown tool ${name}.`);
      return tools[name](params);
    },
  };

  return {
    async request(method, params = {}) {
      let handler = methods[method];
      if (!handler) throw new Error(`Method ${method} is not supported.`);
      return handler(params);
    },
  };
}
