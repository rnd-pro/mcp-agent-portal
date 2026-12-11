/**
 * The backend's side of the symbiote-desktop service contract (symbiote-ui `docs/desktop.md`): a desktop shell that
 * supervises this backend names its own pid in SYMBIOTE_DESKTOP_PARENT_PID, reads where the backend listens from the
 * first line on stdout, and expects the backend to stop when the shell is gone, even after a force quit.
 * symbiote-ui `desktop/node` has the same parent watch; this checkout pins a symbiote-ui without it.
 * @module desktop-service
 */

export const PARENT_PID_ENV = 'SYMBIOTE_DESKTOP_PARENT_PID';

const WATCH_MS = 2000;

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number|null} the supervising shell's pid
 */
export function supervisorPid(env = process.env) {
  let pid = Number.parseInt(env[PARENT_PID_ENV] || '', 10);
  return pid > 0 ? pid : null;
}

/**
 * Keep stdout for the endpoint line only: everything else this process prints goes to stderr, so no log line can
 * come first.
 * @returns {(port: number) => void} reports the endpoint once the server listens
 */
export function claimStdoutForEndpoint() {
  let writeStdout = process.stdout.write.bind(process.stdout);
  process.stdout.write = /** @type {any} */ (process.stderr.write.bind(process.stderr));
  console.log = console.error;
  return (port) => {
    writeStdout(`${JSON.stringify({
      url: `http://127.0.0.1:${port}/`,
    })}\n`);
  };
}

/**
 * @param {number} pid
 */
function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
}

/**
 * Calls `onGone` once the supervising shell has exited.
 * @param {{ pid: number, onGone: () => void, intervalMs?: number }} options
 * @returns {() => void} stops watching
 */
export function watchSupervisor({ pid, onGone, intervalMs = WATCH_MS }) {
  let timer = setInterval(() => {
    if (running(pid)) return;
    clearInterval(timer);
    onGone();
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
