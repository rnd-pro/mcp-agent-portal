// Read-only checks for the macOS development window. Never stage resources, spawn a tool or open a profile.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyPortalWebBuild } from '../../scripts/diagnostics/portal-web-build.js';

let desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let portal = path.dirname(desktop);
let env = process.env;
let isolated = process.argv.includes('--isolated');

/** @param {string} file */
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** @param {string} file */
function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) return false;
    throw error;
  }
}

function checkToolchain() {
  if (process.platform !== 'darwin') throw new Error('Use macOS for the WKWebView check.');
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error('Use Node.js 20 or later.');
  let missing = ['cargo', 'rustc', 'cc'].filter(tool =>
    !env.PATH?.split(path.delimiter).some(dir => executable(path.join(dir, tool))));
  if (missing.length) throw new Error('Add to PATH before running dev: ' + missing.join(', '));
  if (env.SDKROOT && path.isAbsolute(env.SDKROOT) && !fs.statSync(env.SDKROOT).isDirectory()) {
    throw new Error('Check SDKROOT.');
  }
}

function checkDesktop() {
  let config = readJson(path.join(desktop, 'src-tauri/tauri.conf.json'));
  let status = path.resolve(desktop, 'src-tauri', config.build.frontendDist, 'index.html');
  for (let file of [status, 'index.js', 'packages/agent-pool-mcp/index.js', 'packages/project-graph-mcp/src/network/server.js']) {
    if (!fs.statSync(path.resolve(portal, file), { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Missing development entry ' + file);
    }
  }
  let dependencies = readJson(path.join(portal, 'package.json')).dependencies;
  for (let name of Object.keys(dependencies)) {
    if (!fs.existsSync(path.join(portal, 'node_modules', name, 'package.json'))) {
      throw new Error('Install checkout dependencies. Missing ' + name);
    }
  }
  let cli = 'node_modules/@tauri-apps/cli';
  let lock = readJson(path.join(desktop, 'package-lock.json'));
  let native = cli + '-darwin-' + process.arch;
  if (!executable(path.join(desktop, 'node_modules/.bin/tauri'))) throw new Error('Run npm ci in desktop.');
  for (let name of [cli, native]) {
    let pkg = readJson(path.join(desktop, name, 'package.json'));
    if (pkg.version !== lock.packages[name]?.version || !fs.existsSync(path.join(desktop, name, pkg.main))) {
      throw new Error('Run npm ci in desktop to restore ' + name);
    }
  }
}

function checkWeb() {
  if (env.AGENT_PORTAL_WEB_ROOT || env.AGENT_PORTAL_DEV_WEB === '1') {
    throw new Error('Unset AGENT_PORTAL_WEB_ROOT and AGENT_PORTAL_DEV_WEB to use dist/web.');
  }
  let { hashedApp, target, builtAt } = verifyPortalWebBuild(path.join(portal, 'dist/web'));
  console.log('Web build', hashedApp, target, builtAt);
}

async function checkIsolation() {
  // The runtime path helpers also install the keychain shim. Only load the pure path guard here.
  let { accountHome, checkDestination, isInside, validateIsolationRoot } =
    await import('../../packages/agent-pool-mcp/src/isolation/path-guard.js');
  let base = env.TEST_ISOLATION_ROOT;
  if (!base) throw new Error('Set TEST_ISOLATION_ROOT to a private temporary directory.');
  let root = validateIsolationRoot(base, []);
  let home = accountHome();
  if (!home || isInside(root, home) || isInside(root, portal) || isInside(portal, root)) {
    throw new Error('Use a temporary directory outside the account home and checkout.');
  }
  let required = ['HOME', 'HARNESS_PROJECT_ROOT', 'HARNESS_STATE_DIR', 'HARNESS_PROFILE_DIR'];
  let allowed = [...required, 'HARNESS_PORTAL_DIR', 'HARNESS_NODE', 'HARNESS_ISOLATE_CLI_HOMES',
    'PORTAL_SECRET_STORE', 'PORTAL_UI_CYCLE'];
  let inherited = Object.keys(env).filter(name =>
    /^(HARNESS_|AGENT_PORTAL_|AGENT_POOL_|PORTAL_|CLAUDE_|CODEX_|KIMI_)/.test(name) && !allowed.includes(name));
  if (inherited.length) throw new Error('Start with a clean environment. Unset ' + inherited.join(', '));
  for (let name of [...required, 'HOME/.agent-portal']) {
    let value = name === 'HOME/.agent-portal' ? path.join(env.HOME, '.agent-portal') : env[name];
    if (!value || !path.isAbsolute(value) || !checkDestination(value, { profiles: [], base }).ok) {
      throw new Error('Set ' + name + ' to an absolute path inside TEST_ISOLATION_ROOT.');
    }
    if (required.includes(name) && !fs.statSync(value, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('Create the directory for ' + name);
    }
  }
  if (env.HARNESS_ISOLATE_CLI_HOMES !== '1' || env.PORTAL_SECRET_STORE !== 'file') {
    throw new Error('Set HARNESS_ISOLATE_CLI_HOMES=1 and PORTAL_SECRET_STORE=file.');
  }
  if (!['0', '1'].includes(env.PORTAL_UI_CYCLE)) throw new Error('Set PORTAL_UI_CYCLE=0 or 1.');
  console.log('Isolated backend paths checked for PORTAL_UI_CYCLE=' + env.PORTAL_UI_CYCLE);
}

function checkOverrides() {
  for (let [name, expected] of [['HARNESS_PORTAL_DIR', portal], ['HARNESS_NODE', process.execPath]]) {
    let value = env[name];
    if (!isolated && !value) continue;
    if (!value || !path.isAbsolute(value) || fs.realpathSync(value) !== fs.realpathSync(expected)) {
      throw new Error('Set ' + name + ' to ' + expected);
    }
  }
}

if (process.argv.slice(2).some(arg => arg !== '--isolated')) {
  throw new Error('Usage: npm run preflight [-- --isolated]');
}
for (let check of [checkToolchain, checkDesktop, checkOverrides, checkWeb, ...(isolated ? [checkIsolation] : [])]) {
  try {
    await check();
  } catch (error) {
    process.exitCode = 1;
    console.error(check.name, error.message);
  }
}
if (!isolated) console.log('Backend isolation was not checked. Use --isolated with a disposable environment.');
console.log('Static checks only. Verify native settings, logs and WKWebView isolation in a disposable macOS account.');
