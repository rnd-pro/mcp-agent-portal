// The tolerances of the host's active resource group for a role: how many attempts a card gets, how many failures of
// the environment it survives, how long a retry waits, how many returns an orchestrator gets. Each model set has its
// own, so they live in the group (or its role) and not in the board.
import { getGroup, resolveGroupRole } from '../../../packages/agent-pool-mcp/src/tools/groups.js';
import { readPortalConfig } from '../../../packages/agent-pool-mcp/src/runtime/paths.js';

/**
 * @param {string|null|undefined} role the stage role (orchestrate, execute, audit)
 * @param {{activeGroup?: string|null, readGroup?: (name: string) => object|null}} [options]
 * @returns {{maxAttempts?: number, environmentFailureLimit?: number, backoffMs?: number, maxBackoffMs?: number, orchestratorReturnCap?: number}} empty when the group sets none
 */
export function groupTolerances(role, {
  activeGroup = readPortalConfig()?.agentPortal?.activeResourceGroup ?? null,
  readGroup = name => getGroup(process.cwd(), name),
} = {}) {
  if (!activeGroup) return {};
  try {
    return resolveGroupRole(readGroup(activeGroup), role)?.tolerances ?? {};
  } catch {
    return {};
  }
}
