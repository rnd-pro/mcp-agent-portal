import { hostAgentBudget } from '../../../packages/agent-pool-mcp/src/runner/host-admission.js';

/**
 * Keep tracker scenarios independent of the test machine's current load and other running agents.
 * @param {number} [percent]
 * @param {number} [running]
 */
export function trackerBudget(percent = 100, running = 0) {
  return hostAgentBudget({
    percent,
    running,
    capacity: {
      state: 'available',
      recommendedMaxParallelTasks: 8,
    },
  });
}
