// The intake side of capability grants: at every task intake, beside role, skills and context, the Portal
// resolves which capabilities the task may invoke (Agent Pool capabilities/grant.js): the explicit role
// grants of `agentPortal.capabilities.roleGrants`, narrowed by the workflow step and the caller's request,
// under the global and project limits. The grant goes into the task scope, so Agent Pool binds it to the
// per-task secret and the hub's capability tools (capability-hub.js) check every call against it on the
// server. A delegated task is narrowed by the grant its delegating chat received at its own intake.
import { capabilityGrantOf, resolveCapabilityGrant, resourceIsolation } from '../../../packages/agent-pool-mcp/src/capabilities/grant.js';
import { resolveCapabilityPolicy } from '../../../packages/agent-pool-mcp/src/capabilities/policy.js';
import { resolveHostResourcesPolicy } from '../../../packages/agent-pool-mcp/src/operations/profiles.js';

const PREPARATIONS = 'runPreparations';

/** @typedef {import('../../../packages/agent-pool-mcp/src/capabilities/grant.js').CapabilityGrant} CapabilityGrant */

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function textOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * The isolation each resource's operation profile would get, from the config's host resources policy.
 * @param {object} config portal config
 */
export function grantIsolationOf(config) {
  return resourceIsolation(resolveHostResourcesPolicy(config?.agentPortal?.hostResources));
}

/**
 * The capability grant of one task, or null when the installation has no capability policy.
 *
 * @param {object} input
 * @param {object} input.config portal config
 * @param {string|null} [input.role] agent slug of the task
 * @param {string|null} [input.projectId]
 * @param {{workflowId?: string, stepId?: string, capabilities?: string[]}|null} [input.request] the intake
 *   caller's `capability_request`: the task's workflow step and the capabilities it asks for (narrows only)
 * @param {boolean} [input.readOnly]
 * @param {CapabilityGrant|null} [input.parent]
 * @returns {CapabilityGrant|null}
 */
export function intakeCapabilityGrant({ config, role = null, projectId = null, request = null, readOnly = false, parent = null }) {
  let document = config?.agentPortal?.capabilities;
  if (!isObject(document)) return null;
  let asked = isObject(request) ? request : {};
  return resolveCapabilityGrant({
    policy: resolveCapabilityPolicy(document),
    projectId,
    workflowId: textOrNull(asked.workflowId),
    stepId: textOrNull(asked.stepId),
    role,
    requested: Array.isArray(asked.capabilities) ? asked.capabilities.filter(item => typeof item === 'string') : [],
    readOnly,
    parent,
    isolationOf: grantIsolationOf(config),
  });
}

/**
 * One row per requested, granted or denied capability: status, source, reason, selected resource and
 * isolation (the hub's list, the editor's grant preview and the demo trace).
 *
 * @param {CapabilityGrant|null} grant
 */
export function grantRows(grant) {
  if (!grant) return [];
  let requested = new Set(grant.requested ?? []);
  return [
    ...Object.entries(grant.capabilities).map(([capability, entry]) => ({
      capability,
      status: 'granted',
      requested: requested.has(capability),
      source: entry.source,
      reason: null,
      message: null,
      resource: entry.resource ?? entry.resources[0] ?? null,
      resources: entry.resources,
      maxCost: entry.maxCost,
      isolation: entry.isolation ?? null,
    })),
    ...grant.denied.map(item => ({
      capability: item.capability,
      status: 'denied',
      requested: requested.has(item.capability),
      source: item.source || null,
      reason: item.code,
      message: item.message,
      resource: null,
      resources: [],
      maxCost: null,
      isolation: null,
    })),
  ];
}

/**
 * The grants roles would receive at one place of a workflow (the editor's grant preview): the given role,
 * or every role with a role grant.
 *
 * @param {import('../../../packages/agent-pool-mcp/src/capabilities/policy.js').CapabilityPolicy} policy
 * @param {{projectId?: string|null, workflowId?: string|null, stepId?: string|null, role?: string|null, requested?: string[]}} context
 * @param {import('../../../packages/agent-pool-mcp/src/capabilities/grant.js').IsolationOf} isolationOf
 */
export function previewGrants(policy, context, isolationOf) {
  let roles = context.role ? [context.role] : Object.keys(policy.roleGrants);
  return roles.map((role) => {
    let grant = resolveCapabilityGrant({
      policy,
      projectId: textOrNull(context.projectId),
      workflowId: textOrNull(context.workflowId),
      stepId: textOrNull(context.stepId),
      role,
      requested: Array.isArray(context.requested) ? context.requested : [],
      isolationOf,
    });
    return {
      role,
      fingerprint: grant.fingerprint,
      requested: grant.requested,
      decide: grant.decide,
      rows: grantRows(grant),
    };
  });
}

/**
 * The grant the delegating chat of a child chat received at its intake, or null for a top-level chat.
 *
 * @param {object} stateGraph
 * @param {object|null} chat the chat the task runs in
 */
export function delegatingGrant(stateGraph, chat) {
  let parentChatId = chat?.parentChatId ?? null;
  if (!parentChatId) return null;
  return capabilityGrantOf(stateGraph.get(`${PREPARATIONS}/${parentChatId}`)?.capabilityGrant);
}
