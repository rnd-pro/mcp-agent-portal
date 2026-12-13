// Board side of the resource policy. The board does not pick models: it supplies the task layer of a run
// (stage, complexity, rework escalation, an owner's authorization), the delegation resolves the route
// (resource-policy/resolve-route.js), Agent Pool enforces it, and the board records it on the run.
import { isDeterministicOperation } from '../../packages/agent-pool-mcp/src/runner/model-routing.js';

/**
 * @param {string|null} stage
 * @returns {boolean} true when the stage is a deterministic operation that must not run an agent
 */
export function isDeterministicStage(stage) {
  return Boolean(stage) && isDeterministicOperation(stage);
}

/**
 * The routing arguments of a stage run, for Agent Pool `delegate_task`. A card that came back for rework
 * escalates one tier with the rework as its recorded reason (the policy stops step escalation at maxTier).
 *
 * @param {object} card workflow card
 * @param {string} stage the column action of the run (orchestrate, execute, audit, publish, scope)
 * @returns {{stage: string, complexity?: string, escalation?: {steps: number, reason: string}, model_authorization?: {approvedBy: string, reason: string}}}
 */
export function workItemRoutingArgs(card, stage) {
  let reworkCycles = Number(card?.metadata?.reworkCycles ?? 0);
  return {
    stage,
    ...(card?.complexity ? { complexity: card.complexity } : {}),
    ...(reworkCycles > 0 ? {
      escalation: {
        steps: 1,
        reason: `rework cycle ${reworkCycles} after a failed audit or release gate`,
      },
    } : {}),
    ...(card?.modelAuthorization ? { model_authorization: card.modelAuthorization } : {}),
  };
}
