import os from 'node:os';
import path from 'node:path';

import { guardPortalPath } from './isolation.js';

/**
 * Where portal settings and portal state live. Settings are one file (`agent-portal.json`) that every portal
 * process on the machine reads; state (snapshot, WAL, chats, board, projects, agent-pool ledger, MCP server
 * registry) belongs to one installation. A host that runs its own installation beside the shared one, like the
 * desktop app, moves only the state with PORTAL_STATE_DIR and keeps reading the shared settings.
 */

/** @returns {string} */
export function sharedPortalDir() {
  return refuseRealHomeUnderTest(path.join(os.homedir(), '.agent-portal'));
}

/**
 * In isolation mode (the test runner, a direct `*.test.js` run, an explicit isolation root or marker) a
 * settings or state path inside a real profile (~/.agent-portal, ~/.local-gateway, provider CLI homes), behind
 * a symlink into one, or in the account home outside the isolation root is refused before any read or write
 * (ops/isolation.js, shared guard in packages/agent-pool-mcp/src/isolation). Normal runs resolve unchanged.
 * @param {string} target
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function refuseRealHomeUnderTest(target, env = process.env) {
  return guardPortalPath(target, env);
}

/**
 * The settings file: PORTAL_CONFIG_PATH, else `~/.agent-portal/agent-portal.json`. Never follows the state dir.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function portalConfigPath(env = process.env) {
  return refuseRealHomeUnderTest(path.resolve(env.PORTAL_CONFIG_PATH || path.join(sharedPortalDir(), 'agent-portal.json')), env);
}

/**
 * Directory of the settings file; machine-wide coordination that must hold for every process sharing these
 * settings (watcher plugin leases) lives here.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function portalSettingsDir(env = process.env) {
  return path.dirname(portalConfigPath(env));
}

/**
 * The installation's state directory: PORTAL_STATE_DIR, else `~/.agent-portal`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function portalStateDir(env = process.env) {
  return refuseRealHomeUnderTest(path.resolve(env.PORTAL_STATE_DIR || sharedPortalDir()), env);
}

/**
 * A path inside the state directory.
 * @param {string[]} parts
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function portalStatePath(parts, env = process.env) {
  return path.join(portalStateDir(env), ...parts);
}
