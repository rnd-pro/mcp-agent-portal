// Start a Portal backend from a release directory, wait for its health gate, and stop a backend by its recorded
// process identity (PID, start time and name: a reused PID is never signalled). Used by the one-shot
// activator for the candidate and for a rollback to the previous release.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { identityState, processExists, readProcessIdentity, readProcessTable } from '../../../packages/agent-pool-mcp/src/operations/process-identity.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * @param {object} options
 * @param {string} options.releaseDir
 * @param {string} options.projectRoot
 * @param {number} options.port
 * @param {number} options.generation the generation the backend must claim
 * @param {string|null} options.activationId
 * @param {string} options.logFile
 * @param {NodeJS.ProcessEnv} [options.env]
 * @returns {{pid: number, child: import('node:child_process').ChildProcess, identity: {pid: number, startedAt: number, name: string}|null}}
 */
export function startRelease({ releaseDir, projectRoot, port, generation, activationId, logFile, env = process.env }) {
  let entry = path.join(releaseDir, 'src', 'node', 'server', 'backend.js');
  if (!fs.existsSync(entry)) throw new Error(`The release ${releaseDir} has no backend entry.`);
  fs.mkdirSync(path.dirname(logFile), {
    recursive: true,
  });
  let log = fs.openSync(logFile, 'a');
  let child = spawn(process.execPath, [
    entry,
    projectRoot,
  ], {
    cwd: releaseDir,
    detached: true,
    stdio: [
      'ignore',
      log,
      log,
    ],
    env: {
      ...env,
      PORTAL_BACKEND: '1',
      AGENT_PORTAL_PORT: String(port),
      PORTAL_RUNTIME_GENERATION: String(generation),
      ...(activationId ? { PORTAL_RUNTIME_ACTIVATION: activationId } : {}),
    },
  });
  child.unref();
  fs.closeSync(log);
  return {
    pid: child.pid,
    child,
    identity: readProcessIdentity(child.pid),
  };
}

/**
 * @param {number} port
 * @param {string} urlPath
 * @param {number} timeoutMs
 * @returns {Promise<any>}
 */
export function getJson(port, urlPath, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    let request = http.get({
      host: '127.0.0.1',
      port,
      path: urlPath,
      timeout: timeoutMs,
    }, response => {
      let chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', reject);
  });
}

/**
 * Wait until the backend on `port` reports the expected generation and commit with every health check passed.
 * @param {object} options
 * @param {number} options.port
 * @param {{generation: number, commit: string|null}} options.expect
 * @param {number} options.timeoutMs
 * @param {number} [options.intervalMs]
 * @param {() => boolean} [options.alive] stop early when the started process has exited
 * @returns {Promise<{ok: boolean, elapsedMs: number, reason: string|null, report: object|null}>}
 */
export async function healthGate({ port, expect, timeoutMs, intervalMs = 250, alive = () => true }) {
  let started = Date.now();
  let report = null;
  let reason = 'no answer';
  while (Date.now() - started < timeoutMs) {
    if (!alive()) {
      reason = 'process exited';
      break;
    }
    try {
      report = await getJson(port, '/api/runtime/continuity');
      let identity = report?.identity ?? {};
      if (identity.generation !== expect.generation) reason = `generation ${identity.generation} instead of ${expect.generation}`;
      else if (expect.commit && identity.commit !== expect.commit) reason = `commit ${identity.commit} instead of ${expect.commit}`;
      else if (!report.health?.ok) reason = `failed checks: ${(report.health?.checks ?? []).filter(check => check.state === 'failed').map(check => check.name).join(', ')}`;
      else {
        return {
          ok: true,
          elapsedMs: Date.now() - started,
          reason: null,
          report,
        };
      }
    } catch (error) {
      reason = error.message;
    }
    await sleep(intervalMs);
  }
  return {
    ok: false,
    elapsedMs: Date.now() - started,
    reason,
    report,
  };
}

/**
 * @param {{pid: number, startedAt: number, name: string}|null} identity
 * @returns {'alive'|'gone'|'reused'|'unknown'} `unknown`: the PID is in use, but the process table cannot be read
 */
export function processState(identity) {
  if (!identity) return 'unknown';
  try {
    return identityState(identity, readProcessTable());
  } catch {
    return processExists(identity.pid) ? 'unknown' : 'gone';
  }
}

/** The answers of stopProcess and stopRelease that prove the end of the process. */
export const ENDED_STATES = new Set([
  'stopped',
  'gone',
  'reused',
]);

/** Wait until `read` gives a state other than `pending`, at most until the deadline. */
async function settledState(read, pending, deadline) {
  let state = read();
  while (pending.includes(state) && Date.now() < deadline) {
    await sleep(100);
    state = read();
  }
  return state;
}

/**
 * Stop the process with this identity: SIGTERM, then SIGKILL after the grace time. A PID that now belongs to
 * another process is left alone, and an unreadable process table is read again within the grace time. Only a process
 * that is proven gone counts as stopped.
 * @param {{pid: number, startedAt: number, name: string}|null} identity
 * @param {{graceMs?: number, proofMs?: number}} [options] `proofMs`: how long the end of a signalled process may stay unproven
 * @returns {Promise<'stopped'|'gone'|'reused'|'unknown'|'unproven'|'survived'>} `unknown`: no signal was sent, the
 *   process may still run; `unproven`: SIGTERM was sent, the process may still run or may end later
 */
export async function stopProcess(identity, { graceMs = 5000, proofMs = 30_000 } = {}) {
  if (!identity) return 'unknown';
  let read = () => processState(identity);
  let state = await settledState(read, ['unknown'], Date.now() + graceMs);
  if (state !== 'alive') return state;
  try {
    process.kill(identity.pid, 'SIGTERM');
  } catch {
    return 'gone';
  }
  state = await settledState(read, ['alive', 'unknown'], Date.now() + graceMs);
  // Without the process table its end still shows by the free PID; a kill needs the proof that it is the same process.
  if (state === 'unknown') state = await settledState(read, ['unknown'], Date.now() + proofMs);
  if (state === 'unknown') return 'unproven';
  if (state !== 'alive') return 'stopped';
  try {
    process.kill(identity.pid, 'SIGKILL');
  } catch {
    return 'stopped';
  }
  state = await settledState(read, ['alive', 'unknown'], Date.now() + 1000);
  if (state === 'unknown') return 'unproven';
  return state === 'alive' ? 'survived' : 'stopped';
}

/**
 * Whether a release this process started still runs. Its own child needs no process table.
 * @param {import('node:child_process').ChildProcess} child
 * @returns {boolean}
 */
export function releaseRuns(child) {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null;
}

/**
 * Stop a release this process started.
 * @param {import('node:child_process').ChildProcess} child
 * @param {{graceMs?: number}} [options]
 * @returns {Promise<'stopped'|'gone'|'survived'>}
 */
export async function stopRelease(child, { graceMs = 5000 } = {}) {
  if (!releaseRuns(child)) return 'gone';
  let read = () => (releaseRuns(child) ? 'alive' : 'stopped');
  child.kill('SIGTERM');
  if (await settledState(read, ['alive'], Date.now() + graceMs) === 'stopped') return 'stopped';
  child.kill('SIGKILL');
  return await settledState(read, ['alive'], Date.now() + graceMs) === 'stopped' ? 'stopped' : 'survived';
}
