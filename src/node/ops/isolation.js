/**
 * Portal side of the shared isolation guard (packages/agent-pool-mcp/src/isolation, see its README.md).
 * Importing this module in a test or review run installs the in-process write guard for the harness
 * profiles (through the pool path helpers) and keeps the built-in local gateway off unless the run asks for
 * it, so a test file run directly cannot bind port 80 or rewrite the real ~/.local-gateway. Normal runs are
 * unchanged.
 */
import { assertDestination, isIsolationMode } from '../../../packages/agent-pool-mcp/src/isolation/path-guard.js';
import { HARNESS_PROFILES } from '../../../packages/agent-pool-mcp/src/runtime/paths.js';

if (isIsolationMode() && process.env.PORTAL_LOCAL_GATEWAY === undefined) process.env.PORTAL_LOCAL_GATEWAY = 'off';

/**
 * Resolve a Portal settings or state path, refusing a real profile, a home fallback or an unsafe isolation
 * root in isolation mode (path-guard.js checkDestination).
 * @param {string} target
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function guardPortalPath(target, env = process.env) {
  return assertDestination(target, {
    profiles: [...HARNESS_PROFILES],
    env,
  });
}

/**
 * The journal and the browser protocol switch together, only in an isolated profile.
 * @returns {boolean}
 */
export function portalCycleEnabled() {
  return process.env.PORTAL_UI_CYCLE === '1' && isIsolationMode()
    && !['true', '1'].includes(process.env.AGENT_PORTAL_DEMO_MODE);
}
