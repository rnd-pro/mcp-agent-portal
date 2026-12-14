// The capability door of the Portal's MCP hub: an in-process server (plugins/capabilities) whose tools let
// an agent discover and invoke the capabilities its task was granted at intake (capability-grant.js).
// The grant is never read from the agent's arguments: the hub passes the caller's route, which it resolved
// from the connection's per-task secret (agent-scope.js callerRoute), and the route carries the task scope
// with the grant that Agent Pool bound to that secret. Every call goes through Agent Pool's invocation core
// (capabilities/invoke.js), which checks the grant before any lease or dispatch, records refusals with
// their reason, admits the call through the host's operation leases and returns artifact references.
import { AGENT_ROUTE_META } from '../google-workspace/agent-servers.js';
import { readConfig } from '../config-store.js';
import { artifactStore } from '../../../packages/agent-pool-mcp/src/capabilities/artifacts.js';
import { AGENT_RUN_SETTINGS, capabilityGrantOf } from '../../../packages/agent-pool-mcp/src/capabilities/grant.js';
import { invokeCapability } from '../../../packages/agent-pool-mcp/src/capabilities/invoke.js';
import { resolveCapabilityPolicy } from '../../../packages/agent-pool-mcp/src/capabilities/policy.js';

export const CAPABILITY_HUB_SERVER = 'capabilities';
const INVOKE_ARGUMENTS = [
  'capability',
  'input',
  'request_id',
  ...AGENT_RUN_SETTINGS,
];

export const CAPABILITY_HUB_TOOLS = Object.freeze([
  {
    name: 'capability_list',
    description: 'List the capabilities this task may invoke (granted at task intake), with their input schemas, the resources the grant allows and its cost ceiling, plus the capabilities that were denied and why.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
    },
  },
  {
    name: 'capability_invoke',
    description: 'Invoke a granted capability. The call waits in the host queue if needed, runs on a resource the grant allows and returns artifact references (art:sha256:...) with their local paths. The project, workflow step and grant come from the task, not from arguments.',
    inputSchema: {
      type: 'object',
      required: [
        'capability',
        'input',
      ],
      properties: {
        capability: {
          type: 'string',
          description: 'A capability from capability_list.',
        },
        input: {
          type: 'object',
          description: 'Input matching the capability\'s schema.',
        },
        request_id: {
          type: 'string',
          description: 'Idempotency id: a repeat returns the first result instead of running again.',
        },
        resource: {
          type: 'string',
          description: 'One of the resources the grant allows for this capability (optional).',
        },
        quality: {
          type: 'string',
          enum: [
            'draft',
            'standard',
            'high',
          ],
        },
      },
      additionalProperties: false,
    },
  },
]);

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
 * The caller's verified route and grant from the hub's `_meta`, never from the arguments.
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
 * @param {object} [options]
 * @param {() => import('../../../packages/agent-pool-mcp/src/capabilities/policy.js').CapabilityPolicy} [options.readPolicy]
 * @param {typeof invokeCapability} [options.invoke]
 * @param {object} [options.deps] invocation dependencies (operations ledger, artifact store) for tests
 */
export function createCapabilityHubServer({ readPolicy = () => resolveCapabilityPolicy(readConfig().agentPortal?.capabilities), invoke = invokeCapability, deps = {} } = {}) {
  let artifacts = deps.artifacts ?? artifactStore();

  function listFor(params) {
    let { route, grant } = callerOf(params);
    if (!grant) {
      return {
        verified: Boolean(route),
        taskId: route?.taskId ?? null,
        capabilities: [],
        denied: [],
        reason: route
          ? 'This task was started without a capability grant.'
          : 'No verified task on this connection: capabilities are granted per task at intake.',
      };
    }
    let policy = readPolicy();
    return {
      verified: true,
      taskId: route.taskId ?? null,
      role: route.role ?? null,
      grant: grant.fingerprint,
      capabilities: Object.entries(grant.capabilities).map(([name, entry]) => ({
        name,
        effect: entry.effect,
        description: policy.contracts[name]?.description ?? null,
        input: policy.contracts[name]?.input ?? null,
        resources: entry.resources,
        maxCost: entry.maxCost,
        pin: entry.pin,
      })),
      denied: grant.denied,
    };
  }

  async function invokeFor(params) {
    let { route, grant } = callerOf(params);
    let args = isObject(params?.arguments) ? params.arguments : {};
    let run = {};
    for (let key of AGENT_RUN_SETTINGS) {
      if (args[key] !== undefined) run[key] = String(args[key]);
    }
    let outcome = await invoke({
      capability: String(args.capability ?? ''),
      input: isObject(args.input) ? args.input : {},
      projectId: grant?.projectId ?? null,
      workflowId: grant?.workflowId ?? null,
      stepId: grant?.stepId ?? null,
      taskId: route?.taskId ?? null,
      requestId: args.request_id ? String(args.request_id) : null,
      run: Object.keys(run).length ? run : null,
      consumer: {
        role: route?.role ?? null,
        consultation: route?.stage === 'consult',
      },
      grant,
      rejectedArguments: Object.keys(args).filter(key => !INVOKE_ARGUMENTS.includes(key)),
    }, {
      policy: readPolicy(),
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
      if (name === 'capability_list') return toolResult(listFor(params));
      if (name === 'capability_invoke') return invokeFor(params);
      throw new Error(`Unknown tool ${name}.`);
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
