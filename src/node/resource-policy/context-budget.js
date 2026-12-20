// The context budget of orchestrator turns: how many tokens the assembled context of a MAIN or project
// orchestrator turn may take before it is compacted, from the resource policy (`modelRouting.contextBudget`
// and `modelRouting.projects[id].contextBudget`, edited in the resource editor). Portal-only: Agent Pool
// does not read it.
import { readConfig } from '../config-store.js';

export const DEFAULT_CONTEXT_BUDGET_TOKENS = 100_000;
const MIN_CONTEXT_BUDGET_TOKENS = 1_000;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function budgetTokens(layer) {
  let tokens = layer?.contextBudget?.tokens;
  return Number.isInteger(tokens) && tokens >= MIN_CONTEXT_BUDGET_TOKENS ? tokens : null;
}

/**
 * @returns {object} the installation's raw `agentPortal.modelRouting`
 */
function savedModelRouting() {
  let modelRouting = readConfig().agentPortal?.modelRouting;
  return isObject(modelRouting) ? modelRouting : {};
}

/**
 * The budget of a turn and the layer that set it: the project's own, else the global, else built in.
 * @param {object} [context]
 * @param {string|null} [context.projectId]
 * @param {object} [modelRouting] raw policy (a draft for the preview); default: the saved policy
 * @returns {{tokens: number, source: 'project'|'global'|'built-in'}}
 */
export function resolveContextBudget({ projectId = null } = {}, modelRouting = savedModelRouting()) {
  let project = projectId ? budgetTokens(modelRouting.projects?.[projectId]) : null;
  if (project) {
    return {
      tokens: project,
      source: 'project',
    };
  }
  let global = budgetTokens(modelRouting);
  return {
    tokens: global ?? DEFAULT_CONTEXT_BUDGET_TOKENS,
    source: global ? 'global' : 'built-in',
  };
}

/**
 * Validation errors of the context budget entries of a raw policy.
 * @param {object} modelRouting
 * @returns {string[]}
 */
export function contextBudgetErrors(modelRouting) {
  let layers = [
    ['modelRouting', modelRouting],
    ...Object.entries(isObject(modelRouting.projects) ? modelRouting.projects : {}).map(([id, layer]) => [`modelRouting.projects.${id}`, layer]),
  ];
  return layers
    .filter(([, layer]) => isObject(layer) && layer.contextBudget !== undefined && !budgetTokens(layer))
    .map(([label]) => `${label}.contextBudget.tokens: must be a whole number of at least ${MIN_CONTEXT_BUDGET_TOKENS}`);
}

/**
 * A token estimate of text for the budget check: about four characters per token. Measured only; the
 * provider's own count of a turn is in the run usage.
 * @param {string|null|undefined} text
 * @returns {number}
 */
export function estimateTokens(text) {
  return Math.ceil(String(text ?? '').length / 4);
}
