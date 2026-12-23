// Delegation adapted to complexity, and the delegation limits of the resource policy on the board
// (`modelRouting.delegation`, Agent Pool delegation-limits.js). A card whose complexity is one of
// `skipPlanning` can use its task as the plan. Only the orchestrator requests execution.
// The per-root convergence cap is the policy's limits, or a lower value the board sets itself in rootConvergence,
// and the policy's spend limit bounds the recorded cost under one root card.
import { delegationLimitsFor } from './resource-policy/delegation-policy.js';

/**
 * @param {string|null} projectId
 * @returns {import('../../packages/agent-pool-mcp/src/runner/delegation-limits.js').DelegationLimits}
 */
export function boardDelegationLimits(projectId) {
  return delegationLimitsFor(projectId ?? null).limits;
}

/**
 * Whether an orchestrate turn of this card would only restate the task: its complexity is one the
 * policy allows using the task as the plan. The orchestrator still chooses the stage.
 *
 * @param {object} card
 * @param {{skipPlanning: string[]}} limits
 * @returns {boolean}
 */
export function skipsPlanning(card, limits) {
  let complexity = String(card?.complexity ?? '').trim();
  return Boolean(complexity) && limits.skipPlanning.includes(complexity);
}

function lowerLimit(boardValue, policyValue) {
  let value = Number(boardValue);
  return Number.isFinite(value) && value > 0 ? Math.min(value, policyValue) : policyValue;
}

/**
 * The per-root convergence cap: per dimension the lower of the board's own value and the policy's.
 *
 * @param {object|undefined} boardOverride normalized `automation.rootConvergence` of the board
 * @param {{maxDepth: number, maxChildren: number, maxRuns: number}} limits
 * @returns {{depth: number, fanout: number, runCount: number}}
 */
export function rootConvergenceLimits(boardOverride, limits) {
  let board = boardOverride && typeof boardOverride === 'object' ? boardOverride : {};
  return {
    depth: lowerLimit(board.depth, limits.maxDepth),
    fanout: lowerLimit(board.fanout, limits.maxChildren),
    runCount: lowerLimit(board.runCount, limits.maxRuns),
  };
}

/**
 * Recorded API-equivalent cost of runs; runs without a reported cost add nothing and are counted.
 *
 * @param {object[]} runs
 * @returns {{costUsd: number, unknownRuns: number}}
 */
export function recordedSpend(runs) {
  let costUsd = 0;
  let unknownRuns = 0;
  for (let run of runs) {
    let cost = Number(run?.cost);
    if (run?.cost === null || run?.cost === undefined || !Number.isFinite(cost)) unknownRuns += 1;
    else costUsd += cost;
  }
  return {
    costUsd,
    unknownRuns,
  };
}
