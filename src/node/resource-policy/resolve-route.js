// The Portal's resolution of the resource policy: the one decision of which provider, exact model, tier,
// ceilings and run limits a launch gets. Layers, least to most specific: global (the policy root: default
// provider, ceilings, default stage tiers and limits), project (`projects[projectId]`: its provider,
// lower ceilings, stage tiers and limits), role (a role's tier or model pin, global or in the project),
// stage (an explicit stage model pin, global or in the project, and a stage's own tool ceiling or limit),
// task (the card's or caller's provider, model, complexity, escalation and authorization). A model pin
// replaces the tier's model and ignores complexity; an escalation still raises it. A later layer
// overrides an earlier one inside the ceilings: a project may lower the tier and tool ceilings, never
// raise them; a tier above the ceiling or a premium model still needs the
// authorization record, which Agent Pool checks when it enforces the route at launch
// (packages/agent-pool-mcp/src/runner/execution-route.js). Every value names the layer it came from.
import {
  MODEL_TIERS,
  approvalRank,
  exactModel,
  explicitModel,
  isModellessProvider,
  isTier,
  modelTierOf,
  readModelRouting,
  tierRank,
} from '../../../packages/agent-pool-mcp/src/runner/model-routing.js';
import { readProviderSettings } from '../../../packages/agent-pool-mcp/src/runner/provider-policy.js';
import { readExecutorPolicy, selectExecutor } from './executor-capabilities.js';

/** @typedef {import('../../../packages/agent-pool-mcp/src/runner/model-routing.js').ModelRoutingPolicy} ModelRoutingPolicy */
/** @typedef {import('../../../packages/agent-pool-mcp/src/runner/execution-route.js').ResolvedRoute} ResolvedRoute */

export const POLICY_LAYERS = Object.freeze(['global', 'project', 'role', 'stage', 'task']);

/**
 * @typedef {object} RouteRequest
 * @property {string|null} [stage] board action or launch path: orchestrate, execute, audit, consult, chat, ...
 * @property {string|null} [role] agent slug
 * @property {string|null} [approvalRole] the role the board resolved for the run, never one a caller named
 * @property {string|null} [projectId]
 * @property {string|null} [complexity] low | normal | high
 * @property {string|null} [provider] explicit provider (task layer)
 * @property {string|null} [model] explicit model (task layer); default/auto mean none
 * @property {{tier?: string, steps?: number, reason?: string}|null} [escalation]
 * @property {{approvedBy?: string, reason?: string}|null} [authorization]
 */

/**
 * A refused resolution, in the route shape Agent Pool passes back as its refusal.
 *
 * @param {string} reason
 * @param {string} message
 * @param {string} stage
 * @returns {ResolvedRoute & {refused: true, message: string}}
 */
function refusedRoute(reason, message, stage) {
  return {
    refused: true,
    deterministic: false,
    provider: null,
    model: null,
    tier: null,
    stage,
    source: 'policy',
    reason,
    message: `❌ ${message} Nothing was started.`,
    resolvedBy: 'portal',
  };
}

/**
 * The first defined value of ordered layer candidates, with its layer.
 *
 * @template T
 * @param {Array<[string, T|null|undefined]>} candidates most specific last
 * @returns {[string, T]|null}
 */
function mostSpecific(candidates) {
  for (let index = candidates.length - 1; index >= 0; index--) {
    let [layer, value] = candidates[index];
    if (value !== null && value !== undefined && value !== '') return [layer, value];
  }
  return null;
}

/**
 * @param {ModelRoutingPolicy} routing
 * @param {object|null} project
 * @param {string} stage
 * @returns {{limits: {softSeconds: number, hardSeconds: number}, source: string}}
 */
function runLimits(routing, project, stage) {
  let [source, limits] = mostSpecific([
    ['global', routing.limits.default],
    ['stage', routing.limits.stages[stage]],
    ['project', project?.limits.default],
    ['project', project?.limits.stages[stage]],
  ]);
  return {
    limits,
    source,
  };
}

/**
 * Resolve the route of one launch.
 *
 * @param {RouteRequest} request
 * @param {object} [policies]
 * @param {ModelRoutingPolicy} [policies.routing]
 * @param {ReturnType<typeof readProviderSettings>} [policies.providerSettings]
 * @param {ReturnType<typeof readExecutorPolicy>} [policies.executors] provider capabilities and stage requirements
 * @returns {ResolvedRoute & {refused?: boolean, message?: string}}
 */
export function resolveRoute(request = {}, {
  routing = readModelRouting(),
  providerSettings = readProviderSettings(),
  executors = readExecutorPolicy(),
} = {}) {
  let stage = String(request.stage || 'delegate');
  let role = request.role ? String(request.role) : null;
  let projectId = request.projectId ? String(request.projectId) : null;
  let complexity = String(request.complexity || 'normal');
  let authorization = request.authorization ?? null;
  if (routing.deterministic.includes(stage)) {
    return {
      deterministic: true,
      provider: null,
      model: null,
      tier: null,
      stage,
      role,
      projectId,
      complexity,
      source: 'deterministic',
      reason: `${stage} is a deterministic operation: no model runs.`,
      resolvedBy: 'portal',
    };
  }
  if (!routing.stages[stage]) {
    return refusedRoute('unknown_stage', `Stage "${stage}" has no tier in the model routing policy.`, stage);
  }
  let project = projectId ? routing.projects[projectId] ?? null : null;
  /** @type {Record<string, string>} */
  let sources = {};
  let reasons = [];

  // The executor: a task or project provider pin, else the first enabled provider with the capabilities the
  // stage requires (executor-capabilities.js).
  let providerPin = mostSpecific([
    ['project', project?.provider],
    ['task', request.provider ? String(request.provider).toLowerCase() : null],
  ]);
  let executor = selectExecutor({
    stage,
    pin: providerPin,
    providerSettings,
    routing,
    executors,
  });
  let provider = executor.provider;
  sources.provider = executor.source;

  let [ceilingSource, maxTier] = mostSpecific([
    ['global', routing.maxTier],
    ['project', project?.maxTier && tierRank(project.maxTier) < tierRank(routing.maxTier) ? project.maxTier : null],
  ]);
  sources.maxTier = ceilingSource;
  let stageTools = routing.toolCeilings.stages[stage];
  let globalTools = stageTools ?? routing.toolCeilings.default;
  let [toolSource, approvalMode] = mostSpecific([
    ['global', globalTools],
    ['stage', stageTools],
    ['project', project?.approvalMode && approvalRank(project.approvalMode) < approvalRank(globalTools) ? project.approvalMode : null],
  ]);
  sources.approvalMode = toolSource;
  let { limits, source: limitSource } = runLimits(routing, project, stage);
  sources.limits = limitSource;

  let common = {
    deterministic: false,
    provider,
    stage,
    role,
    projectId,
    complexity,
    ceiling: {
      maxTier,
      approvalMode,
    },
    limits,
    authorization,
    ...(request.approvalRole ? { approvalRole: String(request.approvalRole) } : {}),
    executor: {
      required: executor.required,
      capabilities: executor.capabilities,
      skipped: executor.skipped,
    },
    resolvedBy: /** @type {'portal'} */ ('portal'),
  };
  if (!provider) {
    return refusedRoute(executor.refusal.reason, executor.refusal.message, stage);
  }
  if (isModellessProvider(provider)) {
    let model = explicitModel(request.model) || null;
    return {
      ...common,
      model,
      tier: null,
      source: model ? 'override' : 'policy',
      reason: `${provider} runs no model.`,
      sources,
    };
  }

  let [tierSource, baseTier] = mostSpecific([
    ['global', routing.stages[stage]],
    ['project', project?.stages[stage]],
    ['role', role ? routing.roles[role] : null],
    ['role', role ? project?.roles[role] : null],
  ]);
  reasons.push(`${tierSource === 'role' ? `role ${role}` : tierSource === 'project' ? `project ${projectId} stage ${stage}` : `stage ${stage}`}: ${baseTier}`);
  let [pinSource, pin] = mostSpecific([
    ['role', role ? routing.overrides.roles[role] : null],
    ['role', role ? project?.overrides.roles[role] : null],
    ['stage', routing.overrides.stages[stage]],
    ['stage', project?.overrides.stages[stage]],
  ]) ?? [null, null];
  let ceiling = tierRank(maxTier);
  let rank = tierRank(baseTier);
  let source = 'policy';
  let model = null;
  if (pin) {
    model = exactModel(provider, pin, routing);
    let pinned = modelTierOf(provider, model, routing);
    if (pinned && isTier(pinned)) rank = tierRank(pinned);
    reasons.push(`${pinSource} pin ${model}: ${pinned ?? 'unclassified'}`);
    sources.model = pinSource;
    sources.tier = pinSource;
  } else {
    sources.tier = tierSource;
  }

  let steps = Number.isInteger(routing.complexity[complexity]) ? routing.complexity[complexity] : 0;
  if (!(complexity in routing.complexity)) reasons.push(`unknown complexity "${complexity}" counted as normal`);
  if (!pin && steps) {
    let stepped = Math.min(Math.max(rank + steps, 0), ceiling);
    if (stepped !== rank) {
      reasons.push(`complexity ${complexity}: ${MODEL_TIERS[stepped]}`);
      sources.tier = 'task';
    }
    rank = stepped;
  }
  if (!pin && rank > ceiling) {
    rank = ceiling;
    reasons.push(`capped at maxTier ${maxTier}`);
  }

  let escalation = request.escalation;
  if (escalation && (escalation.tier || escalation.steps)) {
    let why = String(escalation.reason ?? '').trim();
    if (!why) {
      return refusedRoute('escalation_without_reason', 'A model escalation needs a recorded reason.', stage);
    }
    // A named tier may go above the ceiling (Agent Pool then asks for an authorization); steps stop at
    // the ceiling and at the policy's escalation.maxSteps.
    let allowedSteps = Math.min(Math.max(0, Math.floor(Number(escalation.steps) || 0)), routing.escalation.maxSteps);
    let target = isTier(escalation.tier)
      ? tierRank(escalation.tier)
      : Math.min(rank + allowedSteps, Math.max(ceiling, rank));
    if (target > rank) {
      reasons.push(`escalated ${MODEL_TIERS[rank]} -> ${MODEL_TIERS[target]}: ${why}`);
      rank = target;
      source = 'escalation';
      model = null;
      sources.tier = 'task';
    }
  }

  let tier = MODEL_TIERS[rank];
  let explicit = explicitModel(request.model);
  if (explicit) {
    model = exactModel(provider, explicit, routing);
    let classified = modelTierOf(provider, model, routing);
    tier = classified ?? 'unclassified';
    source = 'override';
    sources.model = 'task';
    sources.tier = 'task';
    reasons.push(`explicit model ${model}${model !== explicit ? ` (alias ${explicit})` : ''}: ${tier}`);
  } else if (model) {
    tier = modelTierOf(provider, model, routing) ?? 'unclassified';
    source = 'override';
  } else {
    model = routing.models[provider]?.[tier] ?? null;
    sources.model = sources.tier;
    if (!model) {
      return refusedRoute('no_model_for_tier', `The model routing policy names no ${provider} model for tier ${tier}; set modelRouting.models.${provider}.${tier}.`, stage);
    }
  }
  if (authorization?.approvedBy && authorization?.reason && isTier(tier) && tierRank(tier) > ceiling) {
    reasons.push(`authorized by ${authorization.approvedBy}: ${authorization.reason}`);
  }

  return {
    ...common,
    model,
    tier,
    source,
    reason: reasons.join('; '),
    sources,
  };
}
