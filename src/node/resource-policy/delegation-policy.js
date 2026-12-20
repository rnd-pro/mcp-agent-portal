// Delegation limits and the technical context step in the resource policy, as the Portal reads them:
// `modelRouting.delegation` (schema in Agent Pool's delegation-limits.js, a project layer only lowers it)
// and `modelRouting.technicalContext` (Portal-only). The limit table names, for every bound on delegated
// work, its value, the layer it came from and whether it is enforced or only measured.
import { readConfig } from '../config-store.js';
import { readModelRouting } from '../../../packages/agent-pool-mcp/src/runner/model-routing.js';
import {
  DELEGATION_ENFORCEMENT,
  DELEGATION_LIMIT_KEYS,
  effectiveDelegationLimits,
} from '../../../packages/agent-pool-mcp/src/runner/delegation-limits.js';
import { TECHNICAL_CONTEXT_DEFAULTS } from '../project-graph/technical-context.js';

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const STAGE_LISTS = [
  'orientStages',
  'checkStages',
];

const TECHNICAL_NUMBERS = {
  maxDirs: [1, 20],
  maxSymbols: [0, 50],
  timeoutSeconds: [5, 600],
  complexityMin: [1, 100],
  similarThreshold: [50, 100],
};

function inRange(value, [min, max]) {
  return Number.isInteger(value) && value >= min && value <= max;
}

/**
 * The technical context step's settings: the saved `modelRouting.technicalContext` over the defaults.
 *
 * @param {object} [modelRouting] raw policy; default: the saved one
 * @returns {import('../project-graph/technical-context.js').TechnicalContextPolicy}
 */
export function resolveTechnicalContextPolicy(modelRouting = readConfig().agentPortal?.modelRouting ?? {}) {
  let saved = isObject(modelRouting?.technicalContext) ? modelRouting.technicalContext : {};
  let policy = {
    ...TECHNICAL_CONTEXT_DEFAULTS,
  };
  if (typeof saved.enabled === 'boolean') policy.enabled = saved.enabled;
  for (let key of STAGE_LISTS) {
    if (Array.isArray(saved[key])) policy[key] = saved[key].map(String);
  }
  for (let [key, range] of Object.entries(TECHNICAL_NUMBERS)) {
    if (inRange(saved[key], range)) policy[key] = saved[key];
  }
  return policy;
}

/**
 * The delegation limits of a project, with the layer of each value.
 *
 * @param {string|null} [projectId]
 * @param {object} [routing] merged policy; default: the saved one
 * @returns {{limits: import('../../../packages/agent-pool-mcp/src/runner/delegation-limits.js').DelegationLimits, sources: Record<string, string>}}
 */
export function delegationLimitsFor(projectId = null, routing = readModelRouting()) {
  return effectiveDelegationLimits(routing, projectId);
}

/**
 * Every bound on delegated work for one project: the policy's delegation limits and the existing
 * concurrency and depth limits, each marked enforced, enforced before launch only, or measured.
 *
 * @param {string|null} projectId
 * @param {object} routing merged policy
 * @returns {{key: string, value: number|string|null, source: string, enforcement: string, at: string}[]}
 */
export function delegationLimitTable(projectId, routing) {
  let { limits, sources } = effectiveDelegationLimits(routing, projectId);
  let rows = DELEGATION_LIMIT_KEYS.map(key => ({
    key: `delegation.${key}`,
    value: limits[key],
    source: sources[key],
    enforcement: DELEGATION_ENFORCEMENT[key].enforcement,
    at: DELEGATION_ENFORCEMENT[key].at,
  }));
  return [
    ...rows,
    {
      key: 'delegation.skipPlanning',
      value: limits.skipPlanning.join(', ') || null,
      source: sources.skipPlanning,
      enforcement: 'enforced',
      at: 'board orchestrate stage: a card of these complexity levels goes to execute with its task as the plan, without a planning turn',
    },
    {
      key: 'nativeSubagents.maxConcurrent',
      value: routing.nativeSubagents.maxConcurrent,
      source: 'global',
      enforcement: 'enforced',
      at: 'Claude Code inside the run (CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS)',
    },
    {
      key: 'nativeSubagents.maxPerRun',
      value: routing.nativeSubagents.maxPerRun,
      source: 'global',
      enforcement: 'enforced',
      at: 'Agent Pool run guard hook, per run',
    },
    {
      key: 'nativeSubagents.types',
      value: routing.nativeSubagents.types.join(', '),
      source: 'global',
      enforcement: 'enforced',
      at: 'Agent Pool run guard hook: another type, or a higher tier, goes to a managed Claude Code child',
    },
    {
      key: 'run.usage',
      value: null,
      source: 'measured',
      enforcement: 'measured',
      at: 'tokens and API-equivalent cost of each run, its sub-agents, helper and consultations (recorded after the run)',
    },
  ];
}

/**
 * Validation errors of the delegation and technical context entries of a raw policy.
 *
 * @param {object} modelRouting
 * @returns {string[]}
 */
export function delegationPolicyErrors(modelRouting) {
  let errors = [];
  let layers = [
    ['modelRouting', modelRouting],
    ...Object.entries(isObject(modelRouting.projects) ? modelRouting.projects : {}).map(([id, layer]) => [`modelRouting.projects.${id}`, layer]),
  ];
  for (let [label, layer] of layers) {
    let delegation = layer?.delegation;
    if (delegation === undefined) continue;
    if (!isObject(delegation)) {
      errors.push(`${label}.delegation: must be an object`);
      continue;
    }
    for (let key of DELEGATION_LIMIT_KEYS) {
      let value = delegation[key];
      if (value === undefined || value === null) continue;
      let valid = key === 'maxSpendUsd'
        ? typeof value === 'number' && value > 0
        : Number.isInteger(value) && value >= (key === 'maxRetries' ? 0 : 1);
      if (!valid) errors.push(`${label}.delegation.${key}: must be ${key === 'maxSpendUsd' ? 'an amount above 0, or null' : 'a whole number'}`);
    }
    if (delegation.skipPlanning !== undefined && !Array.isArray(delegation.skipPlanning)) {
      errors.push(`${label}.delegation.skipPlanning: must be a list of complexity levels`);
    }
  }
  let technical = modelRouting.technicalContext;
  if (technical !== undefined) {
    if (!isObject(technical)) return [...errors, 'modelRouting.technicalContext: must be an object'];
    if (technical.enabled !== undefined && typeof technical.enabled !== 'boolean') {
      errors.push('modelRouting.technicalContext.enabled: must be true or false');
    }
    for (let key of STAGE_LISTS) {
      if (technical[key] !== undefined && !Array.isArray(technical[key])) errors.push(`modelRouting.technicalContext.${key}: must be a list of stages`);
    }
    for (let [key, range] of Object.entries(TECHNICAL_NUMBERS)) {
      if (technical[key] !== undefined && !inRange(technical[key], range)) {
        errors.push(`modelRouting.technicalContext.${key}: must be a whole number from ${range[0]} to ${range[1]}`);
      }
    }
  }
  return errors;
}
