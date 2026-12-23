// Read, validate, preview and save the resource policy for the resource editor. The policy is the
// installation's `agentPortal.providers` and `agentPortal.modelRouting` in agent-portal.json, the source
// Agent Pool reads on every launch, so a saved change applies to the next eligible run without a restart.
import crypto from 'node:crypto';
import { readConfig, updateConfig } from '../config-store.js';
import {
  MODEL_TIERS,
  APPROVAL_MODES,
  OBSERVED_MODEL_ACTIONS,
  OBSERVED_MODEL_DEVIATIONS,
  builtInModelRouting,
  exactModel,
  mergeModelRouting,
} from '../../../packages/agent-pool-mcp/src/runner/model-routing.js';
import { CLAUDE_REASONING_EFFORTS, isReasoningEffort } from '../../../packages/agent-pool-mcp/src/runner/reasoning-effort.js';
import { providerSettingsOf } from '../../../packages/agent-pool-mcp/src/runner/provider-policy.js';
import { VALID_PROVIDERS } from '../../../packages/agent-pool-mcp/src/runner/provider-registry.js';
import { premiumRoleErrors } from '../../../packages/agent-pool-mcp/src/runner/model-restrictions.js';
import { enforceRoute } from '../../../packages/agent-pool-mcp/src/runner/execution-route.js';
import { claudeRunGuard } from '../../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import { consultationPolicyErrors, resolveConsultation } from '../../../packages/agent-pool-mcp/src/runner/consultation-modes.js';
import { resolveRoute } from './resolve-route.js';
import { contextBudgetErrors, resolveContextBudget } from './context-budget.js';
import { delegationLimitTable, delegationPolicyErrors, resolveTechnicalContextPolicy } from './delegation-policy.js';
import { BOARD_STAGES, runLimitMap } from './run-limit-map.js';
import { executorPolicyErrors, resolveExecutorPolicy } from './executor-capabilities.js';

/**
 * @typedef {object} PolicyDocument
 * @property {{enabled: string[], default: string|null}|null} providers raw `agentPortal.providers`
 * @property {object} modelRouting raw `agentPortal.modelRouting` (the installation's override)
 */

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {PolicyDocument} document
 * @returns {string}
 */
export function policyRevision(document) {
  return crypto.createHash('sha256').update(JSON.stringify([document.providers ?? null, document.modelRouting ?? {}])).digest('hex').slice(0, 16);
}

/**
 * @returns {PolicyDocument}
 */
export function readPolicyDocument() {
  let agentPortal = readConfig().agentPortal ?? {};
  return {
    providers: isObject(agentPortal.providers) ? agentPortal.providers : null,
    modelRouting: isObject(agentPortal.modelRouting) ? agentPortal.modelRouting : {},
  };
}

function tierErrors(map, label) {
  return Object.entries(isObject(map) ? map : {})
    .filter(([, tier]) => !MODEL_TIERS.includes(tier))
    .map(([key, tier]) => `${label}.${key}: unknown tier "${tier}"`);
}

function limitErrors(limit, label) {
  if (limit === undefined || limit === null) return [];
  let soft = Number(limit?.softSeconds);
  let hard = Number(limit?.hardSeconds);
  if (!Number.isInteger(soft) || !Number.isInteger(hard) || soft < 60 || hard < soft) {
    return [`${label}: soft and hard seconds must be whole numbers, soft at least 60 and hard not below soft`];
  }
  return [];
}

function effortErrors(setting) {
  if (setting === undefined) return [];
  if (!isObject(setting)) return ['modelRouting.reasoningEffort: must be an object'];
  let entries = Object.entries(isObject(setting.stages) ? setting.stages : {})
    .map(([stage, effort]) => [`stages.${stage}`, effort]);
  if (setting.default !== undefined) entries.push(['default', setting.default]);
  return entries
    .filter(([, effort]) => !isReasoningEffort(effort))
    .map(([key]) => `modelRouting.reasoningEffort.${key}: must be one of ${CLAUDE_REASONING_EFFORTS.join(', ')}`);
}

function ceilingErrors(layer, label) {
  let errors = [];
  if (layer.maxTier !== undefined && layer.maxTier !== null && (!MODEL_TIERS.includes(layer.maxTier) || layer.maxTier === 'premium')) {
    errors.push(`${label}.maxTier: must be routine, planning or architecture`);
  }
  if (layer.approvalMode !== undefined && layer.approvalMode !== null && !APPROVAL_MODES.includes(layer.approvalMode)) {
    errors.push(`${label}.approvalMode: must be one of ${APPROVAL_MODES.join(', ')}`);
  }
  return errors;
}

function pinErrors(overrides, label) {
  let errors = [];
  for (let kind of ['stages', 'roles']) {
    for (let [key, model] of Object.entries(isObject(overrides?.[kind]) ? overrides[kind] : {})) {
      if (typeof model !== 'string' || !model.trim()) errors.push(`${label}.overrides.${kind}.${key}: must be a model id`);
    }
  }
  return errors;
}

function premiumRolePolicyErrors(modelRouting) {
  let setting = modelRouting.premiumRoles;
  if (setting === undefined) return [];
  if (!isObject(setting)) return ['modelRouting.premiumRoles: must be an object'];
  let routing = mergeModelRouting(builtInModelRouting(), modelRouting);
  let errors = Object.entries(premiumRoleErrors(setting))
    .flatMap(([role, found]) => found.map(problem => `modelRouting.premiumRoles.${role}: ${problem}`));
  for (let [role, entry] of Object.entries(routing.premiumRoles)) {
    let label = `modelRouting.premiumRoles.${role}`;
    for (let stage of entry.stages) {
      if (!Object.hasOwn(routing.stages, stage)) errors.push(`${label}.stages: unknown stage "${stage}"`);
      else if (!BOARD_STAGES.includes(stage)) errors.push(`${label}.stages: "${stage}" never uses a role approval, only stages the board starts do (${BOARD_STAGES.join(', ')})`);
    }
    for (let model of entry.models) {
      if (exactModel('claude', model, routing) !== model) errors.push(`${label}.models: "${model}" is an alias, not an exact model id`);
    }
  }
  return errors;
}

/**
 * @param {ReturnType<typeof mergeModelRouting>} routing
 * @param {{projectId: string|null, role: string|null, stage: string}} context
 * @returns {{mode: string, modes: string[], resources: string[], sources: Record<string, string>}|{refused: string, message: string}}
 */
function consultationPreview(routing, context) {
  let grant = resolveConsultation(routing, context);
  if (!grant.ok) {
    return {
      refused: grant.reason,
      message: grant.message,
    };
  }
  return {
    mode: grant.mode,
    modes: grant.allowed.modes,
    resources: grant.allowed.resources,
    sources: grant.sources,
  };
}

/**
 * Every problem of a policy document, or an empty list. Entries the policy reader would drop are
 * reported instead of silently saved.
 *
 * @param {PolicyDocument} document
 * @returns {string[]}
 */
export function validatePolicyDocument(document) {
  let errors = [];
  let { providers, modelRouting } = document;
  if (providers !== null && providers !== undefined) {
    if (!isObject(providers) || !Array.isArray(providers.enabled)) {
      errors.push('providers.enabled: must be a list of provider ids');
    } else {
      for (let id of providers.enabled) {
        if (!VALID_PROVIDERS.has(String(id))) errors.push(`providers.enabled: unknown provider "${id}"`);
      }
      if (providers.default && !providers.enabled.includes(providers.default)) {
        errors.push('providers.default: must be an enabled provider');
      }
    }
  }
  if (!isObject(modelRouting)) return [...errors, 'modelRouting: must be an object'];
  errors.push(...ceilingErrors({ maxTier: modelRouting.maxTier }, 'modelRouting'));
  if (modelRouting.allowPremium !== undefined && typeof modelRouting.allowPremium !== 'boolean') {
    errors.push('modelRouting.allowPremium: must be true or false');
  }
  for (let [provider, byTier] of Object.entries(isObject(modelRouting.models) ? modelRouting.models : {})) {
    for (let [tier, model] of Object.entries(isObject(byTier) ? byTier : {})) {
      if (!MODEL_TIERS.includes(tier)) errors.push(`modelRouting.models.${provider}.${tier}: unknown tier`);
      if (typeof model !== 'string' || !model.trim()) errors.push(`modelRouting.models.${provider}.${tier}: must be a model id`);
    }
  }
  errors.push(...tierErrors(modelRouting.stages, 'modelRouting.stages'));
  errors.push(...tierErrors(modelRouting.roles, 'modelRouting.roles'));
  errors.push(...tierErrors(modelRouting.modelTiers, 'modelRouting.modelTiers'));
  errors.push(...pinErrors(modelRouting.overrides, 'modelRouting'));
  let toolCeilings = isObject(modelRouting.toolCeilings) ? modelRouting.toolCeilings : {};
  if (toolCeilings.default !== undefined && !APPROVAL_MODES.includes(toolCeilings.default)) {
    errors.push(`modelRouting.toolCeilings.default: must be one of ${APPROVAL_MODES.join(', ')}`);
  }
  for (let [stage, mode] of Object.entries(isObject(toolCeilings.stages) ? toolCeilings.stages : {})) {
    if (!APPROVAL_MODES.includes(mode)) errors.push(`modelRouting.toolCeilings.stages.${stage}: must be one of ${APPROVAL_MODES.join(', ')}`);
  }
  let limits = isObject(modelRouting.limits) ? modelRouting.limits : {};
  errors.push(...limitErrors(limits.default, 'modelRouting.limits.default'));
  for (let [stage, limit] of Object.entries(isObject(limits.stages) ? limits.stages : {})) {
    errors.push(...limitErrors(limit, `modelRouting.limits.stages.${stage}`));
  }
  errors.push(...effortErrors(modelRouting.reasoningEffort));
  let maxSteps = modelRouting.escalation?.maxSteps;
  if (maxSteps !== undefined && (!Number.isInteger(maxSteps) || maxSteps < 0)) {
    errors.push('modelRouting.escalation.maxSteps: must be a whole number, 0 or more');
  }
  let onMismatch = modelRouting.observedModel?.onMismatch;
  if (onMismatch !== undefined && !OBSERVED_MODEL_ACTIONS.includes(onMismatch)) {
    errors.push(`modelRouting.observedModel.onMismatch: must be one of ${OBSERVED_MODEL_ACTIONS.join(', ')}`);
  }
  let deviations = modelRouting.observedModel?.deviations;
  if (deviations !== undefined && !OBSERVED_MODEL_DEVIATIONS.includes(deviations)) {
    errors.push(`modelRouting.observedModel.deviations: must be one of ${OBSERVED_MODEL_DEVIATIONS.join(', ')}`);
  }
  let allowedModels = modelRouting.observedModel?.allowedModels;
  if (allowedModels !== undefined && (!Array.isArray(allowedModels) || allowedModels.some(model => typeof model !== 'string' || !model.trim()))) {
    errors.push('modelRouting.observedModel.allowedModels: must be a list of model ids');
  }
  // The read-only stage guard (P5): off unless the owner lists stages.
  let readOnlyStages = modelRouting.readOnlyStages;
  if (readOnlyStages !== undefined && (!Array.isArray(readOnlyStages) || readOnlyStages.some(stage => typeof stage !== 'string' || !stage.trim()))) {
    errors.push('modelRouting.readOnlyStages: must be a list of stage names');
  }
  errors.push(...premiumRolePolicyErrors(modelRouting));
  errors.push(...contextBudgetErrors(modelRouting));
  errors.push(...delegationPolicyErrors(modelRouting));
  errors.push(...consultationPolicyErrors(modelRouting));
  errors.push(...executorPolicyErrors(modelRouting));
  for (let [id, layer] of Object.entries(isObject(modelRouting.projects) ? modelRouting.projects : {})) {
    let label = `modelRouting.projects.${id}`;
    if (!isObject(layer)) {
      errors.push(`${label}: must be an object`);
      continue;
    }
    errors.push(...ceilingErrors(layer, label));
    if (layer.premiumRoles !== undefined) errors.push(`${label}.premiumRoles: a project cannot approve a premium model`);
    if (layer.provider && !VALID_PROVIDERS.has(String(layer.provider))) errors.push(`${label}.provider: unknown provider "${layer.provider}"`);
    errors.push(...tierErrors(layer.stages, `${label}.stages`));
    errors.push(...tierErrors(layer.roles, `${label}.roles`));
    errors.push(...pinErrors(layer.overrides, label));
    errors.push(...limitErrors(layer.limits?.default, `${label}.limits.default`));
    for (let [stage, limit] of Object.entries(isObject(layer.limits?.stages) ? layer.limits.stages : {})) {
      errors.push(...limitErrors(limit, `${label}.limits.stages.${stage}`));
    }
  }
  return errors;
}

/**
 * Save a validated policy document, keeping every other `agentPortal` setting. Refuses a stale edit
 * (`baseRevision` is not the stored revision) instead of overwriting a newer one.
 *
 * @param {PolicyDocument & {baseRevision?: string}} update
 * @returns {{ok: true, revision: string} | {ok: false, status: number, errors: string[], revision?: string}}
 */
export function savePolicyDocument(update) {
  let document = {
    providers: update.providers ?? null,
    modelRouting: update.modelRouting ?? {},
  };
  let errors = validatePolicyDocument(document);
  if (errors.length) {
    return {
      ok: false,
      status: 400,
      errors,
    };
  }
  return updateConfig((config) => {
    let agentPortal = isObject(config.agentPortal) ? config.agentPortal : {};
    let current = {
      providers: isObject(agentPortal.providers) ? agentPortal.providers : null,
      modelRouting: isObject(agentPortal.modelRouting) ? agentPortal.modelRouting : {},
    };
    let currentRevision = policyRevision(current);
    if (update.baseRevision && update.baseRevision !== currentRevision) {
      return {
        ok: false,
        status: 409,
        errors: ['The policy changed since it was loaded; reload it and apply the edit again.'],
        revision: currentRevision,
      };
    }
    let next = {
      ...agentPortal,
      modelRouting: document.modelRouting,
    };
    if (document.providers) next.providers = document.providers;
    else delete next.providers;
    config.agentPortal = next;
    return {
      ok: true,
      revision: policyRevision(document),
    };
  });
}

/**
 * The effective route of every stage that runs a model, for one project, role and task context, with
 * the layer of each value and Agent Pool's verdict on it (the same check it applies at launch). A board stage
 * is shown as if the board had resolved the role for it (its recorded role choice or a connected agent).
 *
 * @param {object} [context]
 * @param {string|null} [context.projectId]
 * @param {string|null} [context.role]
 * @param {string|null} [context.complexity]
 * @param {string|null} [context.provider]
 * @param {string|null} [context.model]
 * @param {PolicyDocument} [document] a draft to preview; default: the saved policy
 * @returns {{rows: object[], subagents: object|null, stages: string[], providers: object, policy: object}}
 */
export function previewPolicy(context = {}, document = readPolicyDocument()) {
  let routing = mergeModelRouting(builtInModelRouting(), document.modelRouting ?? {});
  let providerSettings = providerSettingsOf(document.providers);
  let executors = resolveExecutorPolicy(document.modelRouting ?? {});
  let stages = Object.keys(routing.stages);
  let rows = stages.map((stage) => {
    let route = resolveRoute({
      stage,
      projectId: context.projectId ?? null,
      role: context.role ?? null,
      approvalRole: BOARD_STAGES.includes(stage) ? context.role ?? null : null,
      complexity: context.complexity ?? null,
      provider: context.provider ?? null,
      model: context.model ?? null,
    }, {
      routing,
      providerSettings,
      executors,
    });
    let verdict = enforceRoute(route, {
      routing,
      providerSettings,
      source: 'the preview',
    });
    return {
      stage,
      provider: route.provider,
      model: route.model,
      tier: route.tier,
      // The standing reasoning effort of the stage: the ceiling of any effort a resource group requests.
      reasoningEffort: routing.reasoningEffort?.stages?.[stage] ?? routing.reasoningEffort?.default ?? null,
      maxTier: route.ceiling?.maxTier ?? null,
      approvalMode: route.ceiling?.approvalMode ?? null,
      softSeconds: route.limits?.softSeconds ?? null,
      hardSeconds: route.limits?.hardSeconds ?? null,
      sources: route.sources ?? {},
      // The capabilities the stage requires and the providers skipped for lacking them.
      executor: route.executor ?? null,
      reason: route.reason,
      // Runs of a read-only stage lose the editing tools, MCP writes and writing shell commands.
      readOnly: routing.readOnlyStages.includes(stage),
      // A consultation an initiator of this stage would get: default mode, allowed modes and resources.
      consultation: consultationPreview(routing, {
        projectId: context.projectId ?? null,
        role: context.role ?? null,
        stage,
      }),
      allowed: verdict.ok,
      refusal: verdict.ok ? null : {
        reason: verdict.refusal.reason,
        message: verdict.refusal.message,
      },
    };
  });
  let guard = claudeRunGuard({ provider: providerSettings.default ?? 'claude' }, routing);
  return {
    rows,
    subagents: guard.subagents,
    stages,
    providers: providerSettings,
    // The orchestrator context budget is Portal policy: Agent Pool's merged routing does not carry it.
    policy: {
      ...routing,
      contextBudget: resolveContextBudget({}, document.modelRouting ?? {}),
      executors,
    },
    contextBudget: resolveContextBudget({ projectId: context.projectId ?? null }, document.modelRouting ?? {}),
    // Every bound on delegated work for the previewed project, marked enforced or measured.
    delegation: delegationLimitTable(context.projectId ?? null, routing),
    // The run limits each launch path gets; queue waits are not part of them.
    runLimits: runLimitMap(rows),
    technicalContext: resolveTechnicalContextPolicy(document.modelRouting ?? {}),
  };
}
