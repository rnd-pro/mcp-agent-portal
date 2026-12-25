// A Portal backend in its own process, with its own home, state, settings and hub folder. The built-in local gateway
// stays off, so the backend takes no shared port and writes no hub file; `registerForCli` writes the one the CLI reads.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
export const CLI_PATH = path.join(ROOT, 'bin', 'mcp-agent-portal.js');

/**
 * @typedef {object} BackendFolders
 * @property {string} home
 * @property {string} stateDir
 * @property {string} gatewayDir
 */

/** @param {number} ms */
export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Repeat a check until it answers something truthy, and return that.
 * @template T
 * @param {() => T | Promise<T>} check
 * @param {number} timeoutMs
 * @param {string} label
 * @returns {Promise<T>}
 */
export async function waitFor(check, timeoutMs, label) {
  let start = Date.now();
  while (Date.now() - start < timeoutMs) {
    let found = await check();
    if (found) return found;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** @returns {Promise<number>} */
export function freePort() {
  return new Promise((resolve, reject) => {
    let probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      let { port } = /** @type {net.AddressInfo} */ (probe.address());
      probe.close(() => resolve(port));
    });
  });
}

/**
 * This process's environment without the Portal variables, pointed at the given folders.
 * @param {BackendFolders} folders
 * @param {Record<string, string>} [extra]
 * @returns {Record<string, string>}
 */
export function backendEnv({ home, stateDir, gatewayDir }, extra = {}) {
  let inherited = Object.entries(process.env).filter(([key]) => !key.startsWith('PORTAL_')
    && key !== 'AGENT_PORTAL_PORT' && key !== 'AGENT_PORTAL_TASK_SECRET');
  return {
    .../** @type {Record<string, string>} */ (Object.fromEntries(inherited)),
    HOME: home,
    PORTAL_STATE_DIR: stateDir,
    PORTAL_CONFIG_PATH: path.join(stateDir, 'agent-portal.json'),
    PORTAL_LOCAL_GATEWAY_DIR: gatewayDir,
    PORTAL_LOCAL_GATEWAY: 'off',
    ...extra,
  };
}

/**
 * Start a backend that may run no agent provider: only the built-in `mock`, which calls no model. Its tasks start
 * without a look at the load and memory of this computer; otherwise a busy one makes them wait.
 * @param {object} [options]
 * @param {string[]} [options.args] arguments of index.js
 * @param {Record<string, string>} [options.env]
 */
export async function startBackendProcess({ args = [], env: extra = {} } = {}) {
  let root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'portal-backend-'));
  let folders = {
    home: path.join(root, 'home'),
    stateDir: path.join(root, 'state'),
    gatewayDir: path.join(root, 'gateway'),
  };
  let project = path.join(root, 'project');
  let backendsDir = path.join(folders.gatewayDir, 'backends');
  for (let dir of [folders.home, folders.stateDir, backendsDir, project]) fs.mkdirSync(dir, { recursive: true });
  let port = await freePort();
  let env = backendEnv(folders, {
    AGENT_POOL_PROVIDERS: '',
    AGENT_POOL_ADMISSION: 'off',
    PORTAL_SECRET_STORE: 'file',
    ...extra,
  });
  let child = spawn(process.execPath, [path.join(ROOT, 'index.js'), '--web', ...args], {
    cwd: project,
    env: { ...env, AGENT_PORTAL_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (let stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      output = (output + chunk).slice(-20_000);
    });
  }
  let running = () => child.exitCode === null && child.signalCode === null;
  let base = `http://127.0.0.1:${port}`;

  async function stop() {
    if (running()) {
      let exited = once(child, 'exit');
      child.kill('SIGTERM');
      let killer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exited;
      clearTimeout(killer);
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  try {
    await waitFor(async () => {
      if (!running()) throw new Error(`the backend ended while it started:\n${output}`);
      return fetch(`${base}/api/health`).then(response => response.ok, () => false);
    }, 40_000, 'the backend');
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    base,
    port,
    project,
    env,
    running,
    output: () => output,
    registerForCli() {
      fs.writeFileSync(path.join(backendsDir, 'portal.json'), JSON.stringify({
        port,
        pid: child.pid,
        name: path.basename(project),
        project,
        startedAt: Date.now(),
      }));
    },
    stop,
  };
}
