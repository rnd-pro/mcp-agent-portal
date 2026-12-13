import os from 'node:os';
import path from 'node:path';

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
 * Under the Node.js test runner (NODE_TEST_CONTEXT) a settings or state path inside the user's real
 * ~/.agent-portal is an isolation failure: the test would read or rewrite the live installation. The real
 * home comes from the account, not from HOME, which the test setup moves (test/setup/isolated-home.js).
 * @param {string} target
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function refuseRealHomeUnderTest(target, env = process.env) {
  if (!env.NODE_TEST_CONTEXT) return target;
  let realHome = path.join(os.userInfo().homedir, '.agent-portal');
  let relative = path.relative(realHome, target);
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
    throw new Error(`Test isolation: ${target} is inside the real ${realHome}; run the tests through npm run test:unit or test:integration.`);
  }
  return target;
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
