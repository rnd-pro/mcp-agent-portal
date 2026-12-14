// The intake side of capability grants: at every task intake, beside role, skills and context, the Portal
// resolves which capabilities the task may invoke (Agent Pool capabilities/grant.js, the layered policy of
// `agentPortal.capabilities`). The grant goes into the task scope, so Agent Pool binds it to the per-task
// secret and the hub's capability tools (capability-hub.js) check every call against it on the server.
// A delegated task is narrowed by the grant its delegating chat received at its own intake.
import { capabilityGrantOf, resolveCapabilityGrant } from '../../../packages/agent-pool-mcp/src/capabilities/grant.js';
import { resolveCapabilityPolicy } from '../../../packages/agent-pool-mcp/src/capabilities/policy.js';

const PREPARATIONS = 'runPreparations';

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function textOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * The capability grant of one task, or null when the installation has no capability policy.
 *
 * @param {object} input
 * @param {object} input.config portal config
 * @param {string|null} [input.role] agent slug of the task
 * @param {string|null} [input.projectId]
 * @param {{workflowId?: string, stepId?: string, capabilities?: string[]}|null} [input.request] the intake
 *   caller's `capability_request`: the task's workflow step and capabilities it asks for (narrowed by policy)
 * @param {boolean} [input.readOnly]
 * @param {import('../../../packages/agent-pool-mcp/src/capabilities/grant.js').CapabilityGrant|null} [input.parent]
 * @returns {import('../../../packages/agent-pool-mcp/src/capabilities/grant.js').CapabilityGrant|null}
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
