import { readModelRouting } from '../../../packages/agent-pool-mcp/src/runner/model-routing.js';
import { isModelDisabled } from '../../../packages/agent-pool-mcp/src/runner/model-restrictions.js';

/**
 * @typedef {object} ClaudeCodeModel
 * @property {string} id
 * @property {string} name
 * @property {string} description
 */

/** @type {ReadonlyArray<ClaudeCodeModel>} */
export const CLAUDE_CODE_MODEL_CATALOG = Object.freeze([
  {
    id: 'default',
    name: 'Default',
    description: 'Claude Code tier default',
  },
  {
    id: 'fable',
    name: 'Fable alias',
    description: 'Claude Code alias for Claude Fable',
  },
  {
    id: 'opus',
    name: 'Opus alias',
    description: 'Claude Code alias for Claude Opus',
  },
  {
    id: 'sonnet',
    name: 'Sonnet alias',
    description: 'Claude Code alias for Claude Sonnet',
  },
  {
    id: 'haiku',
    name: 'Haiku alias',
    description: 'Claude Code alias for Claude Haiku',
  },
  {
    id: 'claude-fable-5-2',
    name: 'Claude Fable 5.2',
    description: 'Most capable widely released Claude model',
  },
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    description: 'Opus-tier model for complex reasoning and agentic coding',
  },
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    description: 'Balanced model for coding, agents, and enterprise workflows',
  },
  {
    id: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    description: 'Fastest current Claude model',
  },
]);

export const CLAUDE_CODE_MODEL_NAMES = new Map(CLAUDE_CODE_MODEL_CATALOG.map(model => [model.id, model.name]));

/**
 * @param {import('../../../packages/agent-pool-mcp/src/runner/model-routing.js').ModelRoutingPolicy} [policy]
 * @returns {ReadonlyArray<ClaudeCodeModel>}
 */
export function claudeModelCatalog(policy = readModelRouting()) {
  return CLAUDE_CODE_MODEL_CATALOG.filter(model => model.id === 'default' || !isModelDisabled(model.id, policy));
}

/**
 * @param {string[]} [userModelIds]
 * @param {import('../../../packages/agent-pool-mcp/src/runner/model-routing.js').ModelRoutingPolicy} [policy]
 * @returns {string[]}
 */
export function claudeServedModelIds(userModelIds = [], policy = readModelRouting()) {
  return [
    ...claudeModelCatalog(policy).map(model => model.id),
    ...userModelIds.filter(id => !isModelDisabled(id, policy)),
  ];
}
