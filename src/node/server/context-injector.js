import { teamInstructions } from '../../../packages/agent-pool-mcp/src/runner/team-instructions.js';

/**
 * The local team rules of direct adapters without a system channel (kimi, codex, antigravity), marked as a
 * local fallback as on the Agent Pool path (team-instructions.js): durable instructions belong in Team
 * Memory. The Claude adapter passes them through its system channel instead.
 * @returns {string} The marked rules, or empty string if none exist.
 */
export function getGlobalTeamRules() {
  let { text, source } = teamInstructions(null);
  if (source !== 'local-fallback') return '';
  return text
    .split('\n')
    .filter(line => line !== '[GLOBAL TEAM CONTEXT AND RULES]' && line !== '[/GLOBAL TEAM CONTEXT AND RULES]')
    .join('\n')
    .trim();
}
