import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let PACKAGES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../packages');

/** MCP servers this checkout ships as submodules, by their config name. */
let BUNDLED_SERVER_PACKAGES = {
  'agent-pool': 'agent-pool-mcp',
  'project-graph': 'project-graph-mcp',
};

/**
 * The command that starts an MCP server. With AGENT_PORTAL_BUNDLED_SERVERS=1 (set by the desktop harness),
 * a server shipped in packages/ runs from that submodule with the backend's own Node instead of the
 * configured command (usually `npx -y <package>`, which runs the npm release).
 * The shared config is not rewritten: the substitution happens only at spawn time.
 * @param {string} serverName
 * @param {{ command: string, args?: string[] }} settings
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ command: string, args: string[], bundled: boolean }}
 */
export function resolveServerLaunch(serverName, settings, env = process.env) {
  let configured = {
    command: settings.command,
    args: settings.args || [],
    bundled: false,
  };
  let packageName = BUNDLED_SERVER_PACKAGES[serverName];
  if (env.AGENT_PORTAL_BUNDLED_SERVERS !== '1' || !packageName) return configured;

  let packageDir = path.join(PACKAGES_DIR, packageName);
  let entry = readBinEntry(packageDir, packageName);
  if (!entry || !fs.existsSync(entry)) return configured;
  return {
    command: process.execPath,
    args: [entry],
    bundled: true,
  };
}

/**
 * @param {string} packageDir
 * @param {string} packageName
 * @returns {string | null}
 */
function readBinEntry(packageDir, packageName) {
  try {
    let pkg = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
    let bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.[packageName];
    return bin ? path.join(packageDir, bin) : null;
  } catch {
    return null;
  }
}
