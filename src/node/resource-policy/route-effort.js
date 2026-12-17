// The reasoning effort of a route the Portal resolves. The resource policy picks provider and model but
// holds no requested effort: that is bound per role in a resource group. A run that names no group of its
// own takes it from the host's active group (agentPortal.activeResourceGroup), and only where that group
// runs the route's exact provider and model: the effort of another model says nothing about this one.
import { getGroup, resolveGroupRole, groupRouteReasoningEffort } from '../../../packages/agent-pool-mcp/src/tools/groups.js';
import { readPortalConfig } from '../../../packages/agent-pool-mcp/src/runtime/paths.js';

// The runners that take a reasoning effort; Agent Pool refuses one for any other provider.
const EFFORT_PROVIDERS = new Set(['codex', 'claude']);

/**
 * @param {{provider?: string|null, model?: string|null, stage?: string|null, refused?: boolean, deterministic?: boolean}} route
 * @param {{activeGroup?: string|null, readGroup?: (name: string) => object|null}} [options]
 * @returns {{reasoningEffort: string, reasoningEffortSource: string}|null} null when no effort is bound
 */
export function routeReasoningEffort(route, {
  activeGroup = readPortalConfig()?.agentPortal?.activeResourceGroup ?? null,
  readGroup = name => getGroup(process.cwd(), name),
} = {}) {
  if (!activeGroup || route?.refused || route?.deterministic || !EFFORT_PROVIDERS.has(route?.provider)) return null;
  let group = readGroup(activeGroup);
  let effort = groupRouteReasoningEffort(resolveGroupRole(group, route.stage), route);
  if (!effort || effort === 'default') return null;
  return {
    reasoningEffort: effort,
    reasoningEffortSource: `group ${activeGroup}`,
  };
}
