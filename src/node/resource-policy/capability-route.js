// The Portal side of workflow capability routing: read, validate, preview and save the installation's
// `agentPortal.capabilities` in agent-portal.json. Portal owns this policy; Agent Pool resolves it again with
// the same resolver before every dispatch (packages/agent-pool-mcp/src/capabilities/resolve.js), so the
// preview shows the route that runs. The preview gives, per workflow step and capability, the effective
// resource, its cost class, the layer every value came from, the ceilings, the pin, the fallback used and
// the reason each candidate was rejected. Availability comes from local checks only (binary, login mode,
// stub-only paid routes); nothing here generates, synthesizes or calls a paid endpoint. Executor
// capabilities (runner guarantees, executor-capabilities.js) are a separate vocabulary.
import crypto from 'node:crypto';
import { readConfig, updateConfig } from '../config-store.js';
import { grantIsolationOf, previewGrants } from './capability-grant.js';
import { ADAPTER_NAMES } from '../../../packages/agent-pool-mcp/src/capabilities/adapters/index.js';
import { availabilityFrom, checkAvailability } from '../../../packages/agent-pool-mcp/src/capabilities/availability.js';
import { adapterNamesOf, adaptersFor } from '../../../packages/agent-pool-mcp/src/capabilities/extensions.js';
import {
  BUILT_IN_CONTRACTS,
  CAPABILITY_ERRORS,
  COST_CLASSES,
  EFFECTS,
  RESOURCE_KINDS,
} from '../../../packages/agent-pool-mcp/src/capabilities/contract.js';
import { QUALITY_LEVELS, capabilityPolicyErrors, resolveCapabilityPolicy } from '../../../packages/agent-pool-mcp/src/capabilities/policy.js';
import { CAPABILITY_LAYERS, paidAuthorized, resolveCapabilityRoute } from '../../../packages/agent-pool-mcp/src/capabilities/resolve.js';

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {object|null} document raw `agentPortal.capabilities`
 * @returns {string}
 */
export function capabilityRevision(document) {
  return crypto.createHash('sha256').update(JSON.stringify(document ?? null)).digest('hex').slice(0, 16);
}

/**
 * @returns {object|null} the installation's raw `agentPortal.capabilities`
 */
export function readCapabilityDocument() {
  let capabilities = readConfig().agentPortal?.capabilities;
  return isObject(capabilities) ? capabilities : null;
}

/**
 * The vocabularies an editor needs; nothing here is installation data.
 * @param {object|null} [document]
 * @returns {object}
 */
export function capabilityCatalog(document = null) {
  let policy = resolveCapabilityPolicy(document);
  let describe = (name, contract) => ({
    name,
    effect: contract.effect,
    description: contract.description ?? '',
    custom: !Object.hasOwn(BUILT_IN_CONTRACTS, name),
  });
  return {
    capabilities: [
      ...Object.entries(BUILT_IN_CONTRACTS).map(([name, contract]) => describe(name, contract)),
      ...Object.entries(policy.contracts).map(([name, contract]) => describe(name, contract)),
    ],
    costClasses: COST_CLASSES,
    resourceKinds: RESOURCE_KINDS,
    effects: EFFECTS,
    qualityLevels: QUALITY_LEVELS,
    adapters: adapterNamesOf(policy),
    layers: CAPABILITY_LAYERS,
    errors: CAPABILITY_ERRORS,
  };
}

/**
 * The rows a preview shows without an explicit target list: every capability selected at the global or a
 * project layer, and every workflow step entry.
 * @param {import('../../../packages/agent-pool-mcp/src/capabilities/policy.js').CapabilityPolicy} policy
 * @param {string|null} projectId
 * @returns {Array<{workflowId: string|null, stepId: string|null, capability: string}>}
 */
function defaultTargets(policy, projectId) {
  let targets = [];
  let seen = new Set();
  let add = (workflowId, stepId, capability) => {
    let key = `${workflowId}|${stepId}|${capability}`;
    if (capability === '*' || seen.has(key)) return;
    seen.add(key);
    targets.push({
      workflowId,
      stepId,
      capability,
    });
  };
  let offered = new Set(Object.values(policy.resources).flatMap(resource => resource.capabilities));
  for (let capability of [...Object.keys(policy.global), ...Object.keys(policy.projects[projectId] ?? {}), ...offered]) add(null, null, capability);
  for (let [workflowId, workflow] of Object.entries(policy.workflows)) {
    for (let capability of Object.keys(workflow.defaults)) add(workflowId, null, capability);
    for (let [stepId, layer] of Object.entries(workflow.steps)) {
      for (let capability of Object.keys(layer)) add(workflowId, stepId, capability);
    }
  }
  return targets;
}

/**
 * @param {object} route
 * @returns {object} a preview row
 */
function previewRow(route) {
  return {
    workflowId: route.workflowId,
    stepId: route.stepId,
    capability: route.capability,
    effect: route.effect,
    allowed: route.ok,
    resource: route.resource,
    provider: route.provider,
    model: route.model,
    kind: route.kind,
    cost: route.cost,
    pinned: route.pinned,
    pin: route.pin,
    override: route.override,
    fallbackUsed: route.fallbackUsed,
    quality: route.quality,
    priority: route.priority,
    sources: route.sources,
    ceilings: route.ceilings,
    notes: route.notes,
    candidates: route.candidates,
    refusal: route.refusal ? {
      code: route.refusal.code,
      class: route.refusal.class,
      message: route.refusal.message,
    } : null,
  };
}

/**
 * The effective capability routes for a project (and optional run settings), with sources, fallback and
 * rejection reasons, plus every resource with its availability.
 *
 * @param {object} [context]
 * @param {string|null} [context.projectId]
 * @param {Array<{workflowId?: string|null, stepId?: string|null, capability: string}>} [context.targets]
 * @param {object|null} [context.run] run-layer settings to preview
 * @param {{role?: string|null, consultation?: boolean}|null} [context.consumer]
 * @param {{workflowId?: string|null, stepId?: string|null, role?: string|null, requested?: string[]}|null} [context.grant]
 *   where to preview role grants (the project is `projectId`)
 * @param {object|null} [document] raw `agentPortal.capabilities` (a draft or the saved one)
 * @param {object} [options]
 * @param {Record<string, object>} [options.availability] precomputed availability per resource id
 * @returns {Promise<object>}
 */
export async function previewCapabilities(context = {}, document = readCapabilityDocument(), { availability = null } = {}) {
  let policy = resolveCapabilityPolicy(document);
  let states = availability ?? await checkAvailability(policy, {
    adapters: await adaptersFor(policy),
  });
  let check = availabilityFrom(states);
  let projectId = context.projectId ?? null;
  let targets = Array.isArray(context.targets) && context.targets.length ? context.targets : defaultTargets(policy, projectId);
  let rows = targets.map(target => previewRow(resolveCapabilityRoute({
    capability: target.capability,
    projectId,
    workflowId: target.workflowId ?? null,
    stepId: target.stepId ?? null,
    run: context.run ?? null,
    consumer: context.consumer ?? null,
  }, policy, { availability: check })));
  return {
    revision: capabilityRevision(document),
    projectId,
    costCeiling: policy.costCeiling,
    errors: capabilityPolicyErrors(document, { adapters: [...ADAPTER_NAMES] }),
    rows,
    grants: previewGrants(policy, {
      ...(isObject(context.grant) ? context.grant : {}),
      projectId,
    }, grantIsolationOf(readConfig())),
    resources: Object.values(policy.resources).map(resource => ({
      id: resource.id,
      capabilities: resource.capabilities,
      kind: resource.kind,
      adapter: resource.adapter,
      provider: resource.provider,
      model: resource.model,
      cost: resource.cost,
      enabled: resource.enabled,
      paidAuthorized: resource.cost === 'paid' ? paidAuthorized(resource) : null,
      credentialRef: resource.credential ? policy.credentials[resource.credential] ?? null : null,
      operationProfile: resource.operationProfile,
      limits: resource.limits,
      availability: states[resource.id] ?? null,
    })),
  };
}

/**
 * Validate and save the capability policy, refusing a stale edit.
 *
 * @param {{document: object|null, baseRevision?: string|null}} update
 * @returns {{ok: boolean, status?: number, errors?: string[], revision: string}}
 */
export function saveCapabilityDocument(update) {
  let document = isObject(update?.document) ? update.document : null;
  let errors = capabilityPolicyErrors(document, { adapters: [...ADAPTER_NAMES] });
  if (errors.length) {
    return {
      ok: false,
      status: 400,
      errors,
      revision: capabilityRevision(readCapabilityDocument()),
    };
  }
  return updateConfig((config) => {
    let agentPortal = isObject(config.agentPortal) ? config.agentPortal : {};
    let currentRevision = capabilityRevision(isObject(agentPortal.capabilities) ? agentPortal.capabilities : null);
    if (update.baseRevision && update.baseRevision !== currentRevision) {
      return {
        ok: false,
        status: 409,
        errors: [
          'The capability policy changed since it was loaded; reload it and apply the edit again.',
        ],
        revision: currentRevision,
      };
    }
    let next = {
      ...agentPortal,
    };
    if (document) next.capabilities = document;
    else delete next.capabilities;
    config.agentPortal = next;
    return {
      ok: true,
      revision: capabilityRevision(document),
    };
  });
}
