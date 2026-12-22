// Executor selection by capability (`modelRouting.executors` in the resource policy): each provider declares
// what its runs can do, each stage requires capabilities, and a launch gets the first eligible provider. The
// policy's own guards add their requirements: an orchestrate-only stage needs the tool-boundary run guard, a
// read-only stage needs the read-only guard. Portal-only, like the context budget: Agent Pool enforces the
// resolved route and never selects an executor itself.
//   executors: {
//     capabilities: { <provider>: ['code-edit', ...] },  replaces the built-in list of that provider
//     required: { default: [...], stages: { <stage>: [...] } }  added to the policy-derived requirements
//   }
// A provider pinned by the task or the project is the only candidate: it runs only when it has the
// capabilities (never replaced by another one). Without a pin the configured default comes first, then the
// other enabled providers in their configured order. Disabled providers are never candidates.
import { readPortalConfig } from '../../../packages/agent-pool-mcp/src/runtime/paths.js';
import { isModellessProvider } from '../../../packages/agent-pool-mcp/src/runner/model-routing.js';

export const EXECUTOR_CAPABILITIES = Object.freeze([
  'code-edit',
  'shell',
  'mcp-hub',
  'native-subagents',
  'session-resume',
  'run-guard',
  'read-only-guard',
]);

// Claude, Codex, OpenCode and Antigravity install run guards in Agent Pool.
const BUILT_IN_CAPABILITIES = {
  claude: [...EXECUTOR_CAPABILITIES],
  codex: ['code-edit', 'shell', 'mcp-hub', 'session-resume', 'run-guard', 'read-only-guard'],
  antigravity: ['code-edit', 'shell', 'mcp-hub', 'session-resume', 'run-guard', 'read-only-guard'],
  opencode: ['code-edit', 'shell', 'mcp-hub', 'session-resume', 'run-guard', 'read-only-guard'],
  kimi: ['code-edit', 'shell'],
};

/**
 * @param {object[]} routes resolved routes that may run this turn
 * @param {boolean} authenticatedHub whether this Portal exposes its MCP endpoint
 * @returns {'tool'|'directive'}
 */
export function stageProtocolForRoutes(routes, authenticatedHub) {
  let authenticatedRunners = ['claude', 'codex', 'opencode', 'antigravity'];
  return authenticatedHub && routes.length > 0 && routes.every(route =>
    !route.refused && authenticatedRunners.includes(route.provider)
    && route.executor?.capabilities?.includes('mcp-hub')) ? 'tool' : 'directive';
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function capabilityList(value) {
  return Array.isArray(value) ? [...new Set(value.filter(item => EXECUTOR_CAPABILITIES.includes(item)))] : [];
}

/**
 * The executor policy of a raw `modelRouting` override, with the built-in capabilities.
 * @param {object} [modelRouting]
 * @returns {{capabilities: Record<string, string[]>, required: {default: string[], stages: Record<string, string[]>}}}
 */
export function resolveExecutorPolicy(modelRouting = {}) {
  let executors = isObject(modelRouting?.executors) ? modelRouting.executors : {};
  let capabilities = Object.fromEntries(Object.entries(BUILT_IN_CAPABILITIES).map(([provider, list]) => [
    provider,
    [...list],
  ]));
  for (let [provider, list] of Object.entries(isObject(executors.capabilities) ? executors.capabilities : {})) {
    capabilities[provider] = capabilityList(list);
  }
  let stages = isObject(executors.required?.stages) ? executors.required.stages : {};
  return {
    capabilities,
    required: {
      default: capabilityList(executors.required?.default),
      stages: Object.fromEntries(Object.entries(stages).map(([stage, list]) => [
        stage,
        capabilityList(list),
      ])),
    },
  };
}

/**
 * The installation's executor policy, from the same source as Agent Pool's model routing.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function readExecutorPolicy(env = process.env) {
  let override = {};
  if (env.AGENT_POOL_MODEL_ROUTING) {
    try {
      override = JSON.parse(env.AGENT_POOL_MODEL_ROUTING);
    } catch {
      override = {};
    }
  } else {
    override = readPortalConfig(env)?.agentPortal?.modelRouting ?? {};
  }
  return resolveExecutorPolicy(override);
}

/**
 * Problems of the `executors` part of a policy draft.
 * @param {object} modelRouting
 * @returns {string[]}
 */
export function executorPolicyErrors(modelRouting = {}) {
  let executors = modelRouting?.executors;
  if (executors === undefined) return [];
  if (!isObject(executors)) return ['modelRouting.executors: must be an object'];
  let errors = [];
  let check = (list, label) => {
    if (!Array.isArray(list)) {
      errors.push(`${label}: must be a list of capabilities`);
      return;
    }
    for (let item of list) {
      if (!EXECUTOR_CAPABILITIES.includes(item)) errors.push(`${label}: unknown capability "${item}" (${EXECUTOR_CAPABILITIES.join(', ')})`);
    }
  };
  for (let [provider, list] of Object.entries(isObject(executors.capabilities) ? executors.capabilities : {})) {
    check(list, `modelRouting.executors.capabilities.${provider}`);
  }
  if (executors.required?.default !== undefined) check(executors.required.default, 'modelRouting.executors.required.default');
  for (let [stage, list] of Object.entries(isObject(executors.required?.stages) ? executors.required.stages : {})) {
    check(list, `modelRouting.executors.required.stages.${stage}`);
  }
  return errors;
}

/**
 * The capabilities a stage requires: the policy's guards for that stage plus the configured ones.
 * @param {string} stage
 * @param {{orchestrateOnlyStages: string[], readOnlyStages: string[]}} routing
 * @param {ReturnType<typeof resolveExecutorPolicy>} executors
 * @returns {string[]}
 */
export function requiredCapabilities(stage, routing, executors) {
  return [...new Set([
    ...(routing.orchestrateOnlyStages.includes(stage) ? ['run-guard'] : []),
    ...(routing.readOnlyStages.includes(stage) ? ['read-only-guard'] : []),
    ...executors.required.default,
    ...(executors.required.stages[stage] ?? []),
  ])];
}

/**
 * Select the executor of one launch.
 * @param {object} request
 * @param {string} request.stage
 * @param {[string, string]|null} request.pin `[layer, provider]` of a task or project provider, or null
 * @param {{enabled: string[], default: string|null}} request.providerSettings
 * @param {{orchestrateOnlyStages: string[], readOnlyStages: string[]}} request.routing
 * @param {ReturnType<typeof resolveExecutorPolicy>} request.executors
 * @returns {{provider: string|null, source: string, required: string[], capabilities: string[], skipped: Array<{provider: string, missing: string[]}>, refusal: {reason: string, message: string}|null}}
 */
export function selectExecutor({ stage, pin, providerSettings, routing, executors }) {
  let required = requiredCapabilities(stage, routing, executors);
  let missingOf = provider => isModellessProvider(provider)
    ? []
    : required.filter(capability => !(executors.capabilities[provider] ?? []).includes(capability));
  let skipped = [];
  let candidates = pin
    ? [pin]
    : [
      ...(providerSettings.default ? [['global', providerSettings.default]] : []),
      ...providerSettings.enabled.filter(provider => provider !== providerSettings.default).map(provider => ['capability', provider]),
    ];
  for (let [source, provider] of candidates) {
    let missing = missingOf(provider);
    if (!missing.length) {
      return {
        provider,
        source,
        required,
        capabilities: [...(executors.capabilities[provider] ?? [])],
        skipped,
        refusal: null,
      };
    }
    skipped.push({
      provider,
      missing,
    });
  }
  let refusal = pin
    ? {
      reason: 'executor_lacks_capability',
      message: `Provider "${pin[1]}" from the ${pin[0]} layer cannot run stage ${stage}: it lacks ${skipped[0].missing.join(', ')} (modelRouting.executors).`,
    }
    : {
      reason: candidates.length ? 'no_capable_executor' : 'no_enabled_provider',
      message: candidates.length
        ? `No enabled provider has the capabilities stage ${stage} requires (${required.join(', ')}): ${skipped.map(item => `${item.provider} lacks ${item.missing.join(', ')}`).join('; ')}.`
        : 'No agent provider is enabled on this installation.',
    };
  return {
    provider: null,
    source: pin?.[0] ?? 'global',
    required,
    capabilities: [],
    skipped,
    refusal,
  };
}
