// The context budget of orchestrator turns: how many tokens the assembled context of a MAIN or project
// orchestrator turn may take before it is compacted. It is a threshold and stops nothing. The resource policy
// can set it (`modelRouting.contextBudget` and `modelRouting.projects[id].contextBudget`, edited in the resource
// editor); otherwise it is half of the real window of the model that runs the turn. Portal-only: Agent Pool
// does not read it.
// The window is what the provider reported for the model after a run (`modelContextWindows`), or the limit the
// model pool publishes. A turn is impossible only when it does not fit into the window beside its answer. Only a
// run measures a window again, so an old measurement sets the threshold but refuses nothing: the next run renews it.
import { readConfig } from '../config-store.js';
import { MODEL_POOL_PROVIDER_ID, isModelPoolModel, readModelPoolDescriptor } from '../../../packages/agent-pool-mcp/src/runner/model-pool-provider.js';

/** The threshold while the window of the model is unknown, and the most a turn is filled with optional detail. */
export const DEFAULT_CONTEXT_BUDGET_TOKENS = 100_000;
const MIN_CONTEXT_BUDGET_TOKENS = 1_000;
const WINDOW_SHARE = 0.5;
const OUTPUT_RESERVE_TOKENS = 20_000;
const OUTPUT_RESERVE_SHARE = 0.2;
const WINDOWS = 'modelContextWindows';
const WINDOW_VALID_MS = 24 * 60 * 60 * 1000;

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

function windowPath(provider, model) {
  return `${WINDOWS}/${encodeURIComponent(`${provider}:${model}`)}`;
}

/**
 * Keep the window a finished run reported (Agent Pool's `stats.contextWindow`) for the next turns on the model.
 * @param {object} stateGraph
 * @param {{provider: string, models: string[], tokens: number, maxOutputTokens: number|null}|null|undefined} reported
 */
export function recordContextWindow(stateGraph, reported) {
  if (!reported?.provider || !Number.isInteger(reported.tokens) || reported.tokens <= 0) return;
  let { provider, tokens, maxOutputTokens = null } = reported;
  for (let model of reported.models ?? []) {
    stateGraph.set(windowPath(provider, model), {
      provider,
      model,
      tokens,
      maxOutputTokens,
      measuredAt: Date.now(),
    }, 'context-window');
  }
}

/**
 * Keep the size a finished run reported for its session on the chat, where it outlives the record of the task. `start`
 * is the size the session began with, null when an earlier run began it.
 * @param {object} stateGraph
 * @param {string} chatId
 * @param {string|null} sessionId
 * @param {{contextTokens?: number|null, contextStartTokens?: number|null, scope?: string}|null|undefined} stats
 */
export function recordSessionSize(stateGraph, chatId, sessionId, stats) {
  if (!sessionId || !stats?.contextTokens) return;
  let known = sessionSize(stateGraph, chatId, sessionId);
  let began = stats.scope === 'resumed_session' ? null : stats.contextStartTokens ?? stats.contextTokens;
  stateGraph.merge(`chats/${chatId}`, {
    sessionSize: {
      sessionId,
      start: known ? known.start : began,
      tokens: stats.contextTokens,
    },
  }, 'context-window');
}

/**
 * @param {object} stateGraph
 * @param {string} chatId
 * @param {string|null|undefined} sessionId
 * @returns {{sessionId: string, start: number|null, tokens: number}|null} null when no run of this session reported one
 */
export function sessionSize(stateGraph, chatId, sessionId) {
  let size = stateGraph.get(`chats/${chatId}`)?.sessionSize;
  return size && size.sessionId === sessionId ? size : null;
}

function modelWindow(stateGraph, { provider, model } = {}) {
  if (!provider || !model) return null;
  if (isModelPoolModel(model)) {
    let limit = readModelPoolDescriptor()?.models[model.slice(MODEL_POOL_PROVIDER_ID.length + 1)]?.limit;
    return limit?.context ? {
      model,
      tokens: limit.context,
      maxOutputTokens: limit.output ?? null,
      measuredAt: Date.now(),
    } : null;
  }
  return stateGraph.get(windowPath(provider, model)) ?? null;
}

/**
 * The window of a turn that runs on one of the given routes, or null when none is known. The threshold follows the
 * smallest known window, so the conversation stays small enough for each of these routes. The turn is impossible only
 * when the largest cannot hold it either: `largest` is null while a window is unknown or its measurement is old.
 * @param {object} stateGraph
 * @param {Array<{provider?: string|null, model?: string|null, refused?: boolean}>} routes
 * @returns {{tokens: number, capacity: number, largest: {model: string, tokens: number, reserve: number, limit: number}|null}|null}
 */
export function turnWindow(stateGraph, routes) {
  let windows = routes.filter(route => !route.refused).map(route => modelWindow(stateGraph, route));
  let known = windows.filter(Boolean);
  if (!known.length) return null;
  let oldest = Date.now() - WINDOW_VALID_MS;
  let certain = known.length === windows.length && known.every(({ measuredAt }) => measuredAt >= oldest);
  let sized = known.map(({ model, tokens, maxOutputTokens }) => {
    let reserve = Math.min(maxOutputTokens ?? Infinity, OUTPUT_RESERVE_TOKENS, Math.floor(tokens * OUTPUT_RESERVE_SHARE));
    return {
      model,
      tokens,
      reserve,
      limit: tokens - reserve,
    };
  }).sort((a, b) => a.limit - b.limit);
  return {
    tokens: sized[0].tokens,
    capacity: sized[0].limit,
    largest: certain ? sized.at(-1) : null,
  };
}

/**
 * The compaction threshold of a turn and what set it: the project's own number, else the global one, else half
 * of the model's window, else the built-in one. A saved number stays inside the window.
 * @param {object} [context]
 * @param {string|null} [context.projectId]
 * @param {{tokens: number, capacity: number}|null} [context.window] the window of the turn, null when unknown
 * @param {object} [modelRouting] raw policy (a draft for the preview); default: the saved policy
 * @returns {{tokens: number, source: 'project'|'global'|'model'|'built-in'}}
 */
export function resolveContextBudget({ projectId = null, window = null } = {}, modelRouting = savedModelRouting()) {
  let capacity = window?.capacity ?? Infinity;
  let project = projectId ? budgetTokens(modelRouting.projects?.[projectId]) : null;
  if (project) {
    return {
      tokens: Math.min(project, capacity),
      source: 'project',
    };
  }
  let global = budgetTokens(modelRouting);
  if (global) {
    return {
      tokens: Math.min(global, capacity),
      source: 'global',
    };
  }
  return window ? {
    tokens: Math.floor(window.tokens * WINDOW_SHARE),
    source: 'model',
  } : {
    tokens: DEFAULT_CONTEXT_BUDGET_TOKENS,
    source: 'built-in',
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
