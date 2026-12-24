import { spawn } from 'node:child_process';
import { mkdirSync, openSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { underDesktop } from '../runtime-continuity/managed-restart.js';

const BACKEND_SCRIPT = fileURLToPath(new URL('./backend.js', import.meta.url));
const ANSWER_DELAY_MS = 200;
const EXIT_DELAY_MS = 300;

/**
 * Replace the running Portal backend: a detached shell starts a new one on the same port, then this process exits.
 * It starts after the answer to the caller is sent. Never under the desktop app: its supervisor starts the backend,
 * and a second start would leave two.
 * @param {object} options
 * @param {{stopAll: () => void}} options.proxyManager
 * @param {string} options.projectRoot
 * @param {() => number|null} options.getPort
 * @param {(error: Error) => void} options.onError
 * @param {{spawn: typeof spawn, exit: (code: number) => void}} [options.system] process functions (tests)
 * @returns {void}
 */
export function scheduleBackendRestart({
  proxyManager,
  projectRoot,
  getPort,
  onError,
  system = {
    spawn,
    exit: code => process.exit(code),
  },
}) {
  if (underDesktop()) throw new Error('The desktop app restarts this backend.');
  setTimeout(async () => {
    try {
      let { removePortFile } = await import('./backend-lifecycle.js');
      restart({
        removePortFile,
        proxyManager,
        projectRoot,
        port: getPort(),
        system,
      });
    } catch (error) {
      onError(error);
    }
  }, ANSWER_DELAY_MS);
}

function restart({ removePortFile, proxyManager, projectRoot, port, system }) {
  let gwDir = process.env.PORTAL_LOCAL_GATEWAY_DIR || path.join(homedir(), '.local-gateway');
  mkdirSync(gwDir, { recursive: true });
  let logFd = openSync(path.join(gwDir, 'restart.log'), 'a');
  proxyManager.stopAll();
  removePortFile(projectRoot);
  try { unlinkSync(path.join(gwDir, 'gateway.pid')); } catch {}
  let restartCommand = [
    'sleep 2 && exec',
    JSON.stringify(process.execPath),
    JSON.stringify(BACKEND_SCRIPT),
    JSON.stringify(path.resolve(projectRoot)),
  ].join(' ');
  // An activator started this process as one certain generation. The successor claims the next one.
  let env = { ...process.env };
  delete env.PORTAL_RUNTIME_GENERATION;
  delete env.PORTAL_RUNTIME_ACTIVATION;
  system.spawn('/bin/sh', ['-c', restartCommand], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...env,
      PORTAL_BACKEND: '1',
      ...(port ? { AGENT_PORTAL_PORT: String(port) } : {}),
    },
  }).unref();
  setTimeout(() => system.exit(0), EXIT_DELAY_MS);
}
