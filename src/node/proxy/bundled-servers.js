import { execFileSync } from 'node:child_process';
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
 * Servers that run from their pinned submodule by default: the Portal is verified against that revision.
 * `"runtime": "npm"` in the server's config entry runs the configured command (usually `npx -y <package>`).
 */
let BUNDLED_BY_DEFAULT = new Set([
  'project-graph',
]);

/**
 * Whether a server runs from its submodule. AGENT_PORTAL_BUNDLED_SERVERS=1 (the desktop harness and the test
 * preload) bundles every shipped server; =0 runs every configured command. Otherwise the server's `runtime`
 * setting decides, then the default above.
 * @param {string} serverName
 * @param {{ runtime?: string }} settings
 * @param {NodeJS.ProcessEnv} env
 * @returns {boolean}
 */
function prefersBundled(serverName, settings, env) {
  if (env.AGENT_PORTAL_BUNDLED_SERVERS === '1') return true;
  if (env.AGENT_PORTAL_BUNDLED_SERVERS === '0') return false;
  if (settings.runtime === 'npm') return false;
  return settings.runtime === 'bundled' || BUNDLED_BY_DEFAULT.has(serverName);
}

/**
 * The command that starts an MCP server. A server shipped in packages/ runs from that submodule with the
 * backend's own Node instead of the configured command when `prefersBundled` says so.
 * The shared config is not rewritten: the substitution happens only at spawn time.
 * @param {string} serverName
 * @param {{ command: string, args?: string[], runtime?: string }} settings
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
  if (!packageName || !prefersBundled(serverName, settings, env)) return configured;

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
 * What a started server runs, for the status route and the start-up log: the bundled package's version and
 * pinned revision, or the configured command.
 * @param {string} serverName
 * @param {{ command: string, args: string[], bundled: boolean }} launch
 * @returns {{ source: 'bundled' | 'configured', version: string | null, revision: string | null, command: string }}
 */
export function describeServerRuntime(serverName, launch) {
  let command = [launch.command, ...launch.args].join(' ');
  if (!launch.bundled) {
    return {
      source: 'configured',
      version: null,
      revision: null,
      command,
    };
  }
  let packageDir = path.join(PACKAGES_DIR, BUNDLED_SERVER_PACKAGES[serverName]);
  return {
    source: 'bundled',
    version: readPackageJson(packageDir)?.version || null,
    revision: readRevision(packageDir),
    command,
  };
}

/**
 * @param {string} packageDir
 * @returns {any}
 */
function readPackageJson(packageDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * The checked-out commit of a submodule; null for an installed package without Git metadata.
 * @param {string} packageDir
 * @returns {string | null}
 */
function readRevision(packageDir) {
  if (!fs.existsSync(path.join(packageDir, '.git'))) return null;
  try {
    return execFileSync('git', [
      '-C',
      packageDir,
      'rev-parse',
      'HEAD',
    ], {
      encoding: 'utf8',
      stdio: [
        'ignore',
        'pipe',
        'ignore',
      ],
      timeout: 3000,
    }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * @param {string} packageDir
 * @param {string} packageName
 * @returns {string | null}
 */
function readBinEntry(packageDir, packageName) {
  let pkg = readPackageJson(packageDir);
  let bin = typeof pkg?.bin === 'string' ? pkg.bin : pkg?.bin?.[packageName];
  return bin ? path.join(packageDir, bin) : null;
}
