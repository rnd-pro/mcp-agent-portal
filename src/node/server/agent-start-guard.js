/**
 * Refuses a Portal backend start or replacement from an agent run. A process whose environment carries a per-task
 * secret is an agent run; the running backend stays untouched and the refusal is reported to the owning Portal
 * when it is reachable, so the attempt is journaled there. This module loads no state and claims nothing.
 *
 * @module server/agent-start-guard
 */

import { resolveCliMcpEndpoint } from '../ops/cli-mcp-endpoint.js';

export const AGENT_START_REFUSAL = 'An agent run may not start or replace the Portal backend; the running backend is unchanged.';

const REPORT_PATH = '/api/runtime/start-refused';
const REPORT_TIMEOUT_MS = 2000;
const SECRET_HEADER = 'X-Agent-Portal-Task-Secret';

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null} the refusal message, or null when the process is not an agent run
 */
export function agentStartRefusal(env = process.env) {
  return env.AGENT_PORTAL_TASK_SECRET ? AGENT_START_REFUSAL : null;
}

/**
 * Best-effort report of a refused start to the owning Portal. Never throws and never changes the refusal.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<void>}
 */
export async function reportRefusedStart(env = process.env) {
  try {
    let endpoint = resolveCliMcpEndpoint(env.PORTAL_MCP_URL);
    if (!endpoint) return;
    await fetch(new URL(REPORT_PATH, endpoint.origin), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [SECRET_HEADER]: env.AGENT_PORTAL_TASK_SECRET,
      },
      body: '{}',
      signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
    });
  } catch {
    // Reporting is best effort: the refusal stands whether or not the owning Portal answers.
  }
}
