// Proof that a process of the replaced app has ended. Copied beside the recovery helper: only Node.js built-ins.
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const PS_TIMEOUT_MS = 5_000;
const START_TOLERANCE_MS = 3_000;

/**
 * Whether the recorded process still runs. `gone` is a proof (no process with this PID, or one with another start
 * time); `unknown` means the PID is in use and the process table does not tell by what.
 * @param {{pid: number, startedAt: number, name: string}} identity
 * @param {{ps?: string, timeoutMs?: number}} [options]
 * @returns {'running'|'gone'|'unknown'}
 */
export function processState(identity, { ps = '/bin/ps', timeoutMs = PS_TIMEOUT_MS } = {}) {
  if (!identity) throw new Error('Missing process identity.');
  try {
    process.kill(identity.pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return 'gone';
    if (error.code !== 'EPERM') throw error;
  }
  let output;
  try {
    // The absolute start time: an elapsed time shifts by the time a loaded host needs for `ps`.
    output = execFileSync(ps, ['-p', String(identity.pid), '-o', 'lstart=', '-o', 'comm='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      env: {
        ...process.env,
        LC_ALL: 'C',
        TZ: 'UTC0',
      },
    }).trim();
  } catch {
    return 'unknown';
  }
  let match = /^\w{3}\s+(\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.+)$/.exec(output);
  let startedAt = match ? Date.parse(`${match[1]} UTC`) : NaN;
  if (!Number.isFinite(startedAt)) return 'unknown';
  if (Math.abs(startedAt - identity.startedAt) > START_TOLERANCE_MS) return 'gone';
  return path.basename(match[2]) === identity.name ? 'running' : 'unknown';
}

/**
 * Wait until the recorded process is proven gone.
 * @param {{pid: number, startedAt: number, name: string}} identity
 * @param {number} timeoutMs
 * @param {Parameters<typeof processState>[1]} [options]
 * @returns {Promise<void>}
 */
export async function waitStopped(identity, timeoutMs, options) {
  let deadline = Date.now() + timeoutMs;
  let state;
  while ((state = processState(identity, options)) !== 'gone') {
    if (Date.now() >= deadline) {
      throw new Error(state === 'unknown'
        ? 'The previous owner is not proven stopped: the process table cannot be read.'
        : 'The previous owner has not stopped.');
    }
    await sleep(200);
  }
}
