import { spawn } from 'node:child_process';
import { openSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND_SCRIPT = fileURLToPath(new URL('./backend.js', import.meta.url));
const ANSWER_DELAY_MS = 200;
const EXIT_DELAY_MS = 300;

/**
 * Replace the running Portal backend: a detached shell starts a new one on the same port, then this process exits.
 * The owner's restart route and MAIN's restart right share it. It starts after the answer to the caller is sent.
 * @param {object} options
 * @param {{stopAll: () => void}} options.proxyManager
 * @param {string} options.projectRoot
 * @param {() => number|null} options.getPort
 * @param {(error: Error) => void} [options.onError] without it an error stays an unhandled rejection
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
      if (!onError) throw error;
      onError(error);
    }
  }, ANSWER_DELAY_MS);
}

function restart({ removePortFile, proxyManager, projectRoot, port, system }) {
  proxyManager.stopAll();
  removePortFile(projectRoot);
  let gwDir = process.env.PORTAL_LOCAL_GATEWAY_DIR || path.join(homedir(), '.local-gateway');
  try { unlinkSync(path.join(gwDir, 'gateway.pid')); } catch {}
  let logFile = path.join(gwDir, 'restart.log');
  let logFd = openSync(logFile, 'a');
  let restartCommand = [
    'sleep 2 && exec',
    JSON.stringify(process.execPath),
    JSON.stringify(BACKEND_SCRIPT),
    JSON.stringify(path.resolve(projectRoot)),
  ].join(' ');
  system.spawn('/bin/sh', ['-c', restartCommand], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...process.env,
      PORTAL_BACKEND: '1',
      ...(port ? { AGENT_PORTAL_PORT: String(port) } : {}),
    },
  }).unref();
  setTimeout(() => system.exit(0), EXIT_DELAY_MS);
}
