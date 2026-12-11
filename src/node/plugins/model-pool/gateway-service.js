import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const LOOPBACK_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
]);
const START_WAIT_MS = 10_000;
const RESPAWN_GAP_MS = 10_000;
const STOP_GRACE_MS = 3_000;

/**
 * The tenant token for this machine's harness tenant. One 0600 file next to the portal settings, so every
 * backend sharing those settings (desktop app, terminal portal) presents the same token to the one gateway.
 * @param {string} file
 * @param {{ create: boolean }} options
 * @returns {string|null}
 */
export function readTokenFile(file, { create }) {
  try {
    return fs.readFileSync(file, 'utf8').trim() || null;
  } catch (error) {
    if (error.code !== 'ENOENT' || !create) return null;
  }
  fs.mkdirSync(path.dirname(file), {
    recursive: true,
    mode: 0o700,
  });
  try {
    fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), {
      mode: 0o600,
      flag: 'wx',
    });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return fs.readFileSync(file, 'utf8').trim() || null;
}

/**
 * Attach to a running model pool gateway, or start one as a child process when `service` is configured.
 * A gateway someone else started is never stopped by the portal.
 * @param {object} options
 * @param {ReturnType<typeof import('./gateway-client.js').createGatewayClient>} options.client
 * @param {string} options.tokenEnv
 * @param {string} options.tokenFile
 * @param {{ entry: string, config: string, state?: string, ledger?: string }|null} options.service
 * @param {string} options.dataDir where the started gateway keeps its counters and ledger
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {typeof spawn} [options.spawnImpl]
 * @param {(line: string) => void} [options.log]
 */
export function createGatewayService({
  client,
  tokenEnv,
  tokenFile,
  service,
  dataDir,
  env = process.env,
  spawnImpl = spawn,
  log = () => {},
}) {
  /** @type {import('node:child_process').ChildProcess|null} */
  let child = null;
  let lastSpawnAt = 0;
  let lastError = null;
  let mode = 'unknown';

  function getToken() {
    return env[tokenEnv] || readTokenFile(tokenFile, { create: false });
  }

  function tokenSource() {
    if (env[tokenEnv]) return 'env';
    return readTokenFile(tokenFile, { create: false }) ? 'file' : 'missing';
  }

  async function healthy() {
    try {
      return (await client.health())?.ok === true;
    } catch {
      return false;
    }
  }

  async function waitHealthy(deadlineMs) {
    while (Date.now() < deadlineMs) {
      if (await healthy()) return true;
      if (!child) return healthy();
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return false;
  }

  function spawnGateway() {
    let target = new URL(client.url);
    if (!LOOPBACK_HOSTS.has(target.hostname) || !target.port) {
      throw new Error(`the portal starts a gateway only on a loopback URL with a port, not ${client.url}`);
    }
    for (let file of [service.entry, service.config]) {
      if (!fs.existsSync(file)) throw new Error(`model pool gateway file not found: ${file}`);
    }
    let token = env[tokenEnv] || readTokenFile(tokenFile, { create: true });
    let args = [
      service.entry,
      'serve',
      '--config',
      service.config,
      '--port',
      target.port,
      '--state',
      service.state || path.join(dataDir, 'state.json'),
      '--ledger',
      service.ledger || path.join(dataDir, 'ledger.jsonl'),
      '--parent-pid',
      String(process.pid),
    ];
    let started = spawnImpl(process.execPath, args, {
      env: {
        ...env,
        [tokenEnv]: token,
      },
      stdio: [
        'ignore',
        'pipe',
        'pipe',
      ],
    });
    child = started;
    lastSpawnAt = Date.now();
    let forward = (chunk) => {
      for (let line of String(chunk).split('\n').filter(Boolean)) log(`[model-pool] ${line}`);
    };
    started.stdout?.on('data', forward);
    started.stderr?.on('data', forward);
    started.once('exit', (code, signal) => {
      if (child !== started) return;
      child = null;
      log(`[model-pool] gateway exited unexpectedly (${signal || code})`);
    });
    started.once('error', (error) => {
      lastError = error.message;
      if (child === started) child = null;
    });
  }

  return {
    getToken,

    /** @returns {Promise<boolean>} whether a gateway answers at the URL */
    async ensureRunning() {
      if (await healthy()) {
        mode = child ? 'owned' : 'attached';
        lastError = null;
        return true;
      }
      if (!service) {
        mode = 'unavailable';
        lastError = `no gateway answers at ${client.url}`;
        return false;
      }
      if (!child) {
        if (Date.now() - lastSpawnAt < RESPAWN_GAP_MS) return false;
        try {
          spawnGateway();
        } catch (error) {
          mode = 'unavailable';
          lastError = error.message;
          return false;
        }
      }
      let up = await waitHealthy(Date.now() + START_WAIT_MS);
      mode = up ? (child ? 'owned' : 'attached') : 'unavailable';
      lastError = up ? null : lastError || 'the started gateway did not become healthy';
      return up;
    },

    /**
     * Start an owned gateway again so it reads its credentials anew. An attached gateway is left alone.
     * @returns {Promise<boolean>} whether the portal restarted it
     */
    async restart() {
      if (!child) return false;
      await this.stop();
      lastSpawnAt = 0;
      return this.ensureRunning();
    },

    async stop() {
      let running = child;
      child = null;
      if (!running || running.exitCode !== null || running.signalCode !== null) return;
      let exited = new Promise((resolve) => running.once('exit', resolve));
      running.kill('SIGTERM');
      let timer = setTimeout(() => running.kill('SIGKILL'), STOP_GRACE_MS);
      await exited;
      clearTimeout(timer);
    },

    status() {
      return {
        mode,
        pid: child?.pid ?? null,
        token: tokenSource(),
        lastError,
      };
    },
  };
}
