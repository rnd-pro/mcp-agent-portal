import { spawn } from 'node:child_process';
import {
  closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmdirSync, unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { underDesktop } from '../runtime-continuity/managed-restart.js';
import { closeManagedPlaywrightBrowsers } from '../browser/managed-playwright.js';

const BACKEND_SCRIPT = fileURLToPath(new URL('./backend.js', import.meta.url));
const ANSWER_DELAY_MS = 200;
const EXIT_DELAY_MS = 300;
let pendingRestart = null;
let shutdown = new AbortController();
let stopBackend = null;
let activeFailureAcks = new Set();

/**
 * @param {() => Promise<void>} stop
 * @returns {void}
 */
export function setBackendShutdown(stop) {
  stopBackend = stop;
}

/** @returns {Promise<{ok: boolean, errors: unknown[]}>} */
export async function cancelBackendRestart() {
  shutdown.abort(new Error('Backend shutdown cancelled the restart.'));
  let request = pendingRestart;
  if (request) {
    if (request.exitTimer) clearTimeout(request.exitTimer);
    clearTimeout(request.timer);
    void failRestart(request, shutdown.signal.reason);
  }
  let results = await Promise.all([...activeFailureAcks]);
  let errors = results.flatMap(result => result.errors);
  return {
    ok: errors.length === 0,
    errors,
  };
}

function toError(reason, fallbackMessage) {
  if (reason instanceof Error) return reason;
  if (typeof reason === 'string' && reason.length) return new Error(reason);
  return new Error(fallbackMessage);
}

function trackAck(promise) {
  activeFailureAcks.add(promise);
  promise.finally(() => {
    activeFailureAcks.delete(promise);
  });
  return promise;
}

function detachCaller(caller) {
  caller.settled = true;
  caller.cleanup?.();
  caller.cleanup = null;
}

function detachAllCallers(request) {
  for (let caller of request.callers) {
    detachCaller(caller);
  }
  request.callers.clear();
}

function detachChild(request) {
  request.detachChild?.();
  request.detachChild = null;
}

function notifyCallers(callers, error) {
  let tasks = [];
  for (let caller of callers) {
    detachCaller(caller);
    try {
      tasks.push(Promise.resolve(caller.onError(error)));
    } catch (callbackError) {
      tasks.push(Promise.reject(callbackError));
    }
  }
  let settled = Promise.allSettled(tasks).then(results => {
    let errors = [];
    for (let result of results) {
      if (result.status !== 'rejected') continue;
      let reason = result.reason;
      console.error(
        '[portal] Restart failure notification failed:',
        reason instanceof Error ? reason.message : String(reason),
      );
      errors.push(reason);
    }
    return {
      ok: errors.length === 0,
      errors,
    };
  });
  return trackAck(settled);
}

function removeUncommittedGate(request, error) {
  if (!request.gateDir) return error;
  let gateDir = request.gateDir;
  request.gateDir = null;
  try {
    rmdirSync(gateDir);
  } catch (cleanupError) {
    if (cleanupError.code !== 'ENOENT') {
      return new AggregateError([
        error,
        cleanupError,
      ], 'Restart gate cleanup failed.');
    }
  }
  return error;
}

function failRestart(request, error) {
  if (request.failureAck) return request.failureAck;
  if (pendingRestart === request) pendingRestart = null;
  clearTimeout(request.timer);
  if (request.exitTimer) clearTimeout(request.exitTimer);
  detachChild(request);
  let resolvedError = removeUncommittedGate(request, error);
  request.failure = resolvedError;
  let callers = [...request.callers];
  request.callers.clear();
  request.failureAck = notifyCallers(callers, resolvedError);
  return request.failureAck;
}

function cancelCaller(request, caller, reason) {
  if (caller.settled) return;
  let error = toError(reason ?? caller.signal?.reason, 'Restart was cancelled.');
  if (request.callers.size <= 1) {
    request.attempt.abort(error);
    void failRestart(request, error);
    return;
  }
  request.callers.delete(caller);
  void notifyCallers([caller], error);
}

function registerCaller(request, onError, signal) {
  let caller = {
    onError,
    signal: signal ?? null,
    settled: false,
    cleanup: null,
  };
  request.callers.add(caller);
  if (signal) {
    let onAbort = () => cancelCaller(request, caller, signal.reason);
    signal.addEventListener('abort', onAbort, {
      once: true,
    });
    caller.cleanup = () => signal.removeEventListener('abort', onAbort);
  }
  return reason => cancelCaller(request, caller, reason);
}

function assertActive(request) {
  shutdown.signal.throwIfAborted();
  request.attempt.signal.throwIfAborted();
  if (request.failure) throw request.failure;
}

/**
 * @param {string} gatewayDir
 * @returns {void}
 */
export function removeOwnedGatewayPid(gatewayDir) {
  let file = path.join(gatewayDir, 'gateway.pid');
  let contents;
  try {
    contents = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  let pid = contents.trim().startsWith('{') ? JSON.parse(contents).pid : Number(contents.trim());
  if (pid === process.pid) unlinkSync(file);
}

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/**
 * Schedule a detached successor on the same port after the caller receives its answer.
 * The helper starts the backend only after browser cleanup and proxy teardown succeed and the
 * parent commits the handoff and exits. The helper waits while the parent is alive.
 * Cancellation, failure or parent loss removes the uncommitted gate.
 * Under the desktop app, the supervisor owns backend restarts.
 * @param {object} options
 * @param {{stopAll: () => void}} options.proxyManager
 * @param {string} options.projectRoot
 * @param {() => number|null} options.getPort
 * @param {(error: Error) => void|Promise<void>} options.onError
 * @param {AbortSignal} [options.signal]
 * @param {{spawn: typeof spawn, exit: (code: number) => void}} [options.system] process functions (tests)
 * @returns {() => void}
 */
export function scheduleBackendRestart({
  proxyManager,
  projectRoot,
  getPort,
  onError,
  signal,
  system = {
    spawn,
    exit: code => process.exit(code),
  },
}) {
  if (underDesktop()) throw new Error('The desktop app restarts this backend.');
  shutdown.signal.throwIfAborted();
  signal?.throwIfAborted();
  if (pendingRestart) {
    return registerCaller(pendingRestart, onError, signal);
  }
  let request = {
    callers: new Set(),
    attempt: new AbortController(),
    timer: null,
    exitTimer: null,
    gateDir: null,
    failure: null,
    failureAck: null,
    detachChild: null,
  };
  pendingRestart = request;
  let cancel = registerCaller(request, onError, signal);
  request.timer = setTimeout(async () => {
    try {
      assertActive(request);
      if (!stopBackend) {
        let closeFailures = await closeManagedPlaywrightBrowsers();
        assertActive(request);
        if (closeFailures.length) {
          throw new AggregateError(closeFailures, 'Managed browser cleanup failed; restart cancelled.');
        }
      }
      let {
        removePortFile,
      } = await import('./backend-lifecycle.js');
      assertActive(request);
      await restart({
        removePortFile,
        proxyManager,
        projectRoot,
        port: getPort(),
        system,
        request,
      });
    } catch (error) {
      await failRestart(request, error);
    }
  }, ANSWER_DELAY_MS);
  return cancel;
}

function buildRestartCommand(gateDir, gate, projectRoot) {
  let quotedGate = shellQuote(gate);
  let quotedDir = shellQuote(gateDir);
  let parentPid = process.pid;
  return [
    'while [ -d ' + quotedDir + ' ] && [ ! -d ' + quotedGate + ' ]; do',
    'kill -0 ' + parentPid + ' 2>/dev/null ||',
    '{ [ -d ' + quotedGate + ' ] || { rmdir ' + quotedDir + ' 2>/dev/null; exit 1; }; };',
    'sleep 1; done;',
    '[ -d ' + quotedGate + ' ] || { rmdir ' + quotedDir + ' 2>/dev/null; exit 1; };',
    'while kill -0 ' + parentPid + ' 2>/dev/null; do sleep 1; done;',
    'rmdir ' + quotedGate + ' && rmdir ' + quotedDir + ' && exec',
    JSON.stringify(process.execPath),
    JSON.stringify(BACKEND_SCRIPT),
    JSON.stringify(path.resolve(projectRoot)),
  ].join(' ');
}

async function spawnHelper({
  system,
  restartCommand,
  logFd,
  env,
  port,
  request,
}) {
  let launch = new AbortController();
  let abortFromShutdown = () => launch.abort(shutdown.signal.reason);
  let abortFromAttempt = () => launch.abort(request.attempt.signal.reason);
  shutdown.signal.addEventListener('abort', abortFromShutdown, {
    once: true,
  });
  request.attempt.signal.addEventListener('abort', abortFromAttempt, {
    once: true,
  });
  try {
    let child = await new Promise((resolve, reject) => {
      let child = system.spawn('/bin/sh', [
        '-c',
        restartCommand,
      ], {
        detached: true,
        signal: launch.signal,
        stdio: [
          'ignore',
          logFd,
          logFd,
        ],
        env: {
          ...env,
          PORTAL_BACKEND: '1',
          ...(port ? { AGENT_PORTAL_PORT: String(port) } : {}),
        },
      });
      let onError = error => {
        child.removeListener('spawn', onSpawn);
        launch.signal.removeEventListener('abort', onAbort);
        reject(error);
      };
      let onAbort = () => {
        child.removeListener('error', onError);
        child.removeListener('spawn', onSpawn);
        child.on('error', () => {});
        reject(launch.signal.reason);
      };
      let onSpawn = () => {
        child.removeListener('error', onError);
        launch.signal.removeEventListener('abort', onAbort);
        if (shutdown.signal.aborted || request.attempt.signal.aborted || request.failure) {
          child.on('error', () => {});
          reject(request.failure ?? request.attempt.signal.reason ?? shutdown.signal.reason);
          return;
        }
        let onChildError = error => {
          void failRestart(request, error);
        };
        let onChildExit = (code, exitSignal) => {
          void failRestart(request, new Error(
            `Restart helper exited before handoff (${exitSignal ?? code}).`,
          ));
        };
        child.on('error', onChildError);
        child.once('exit', onChildExit);
        request.detachChild = () => {
          child.removeListener('error', onChildError);
          child.removeListener('exit', onChildExit);
        };
        resolve(child);
      };
      child.once('error', onError);
      child.once('spawn', onSpawn);
      if (launch.signal.aborted) {
        onAbort();
        return;
      }
      launch.signal.addEventListener('abort', onAbort, {
        once: true,
      });
    });
    child.unref();
  } finally {
    shutdown.signal.removeEventListener('abort', abortFromShutdown);
    request.attempt.signal.removeEventListener('abort', abortFromAttempt);
    closeSync(logFd);
  }
}

async function completeHandoff({
  request,
  gate,
  removePortFile,
  projectRoot,
  proxyManager,
  system,
}) {
  let stoppingBackend = false;
  try {
    assertActive(request);
    if (stopBackend) {
      stoppingBackend = true;
      await stopBackend();
    } else {
      proxyManager.stopAll();
    }
    assertActive(request);
    detachChild(request);
    removePortFile(projectRoot);
    mkdirSync(gate, {
      mode: 0o700,
    });
    request.gateDir = null;
  } catch (error) {
    await failRestart(request, error);
    if (stoppingBackend && !shutdown.signal.aborted) system.exit(1);
    return;
  }
  detachAllCallers(request);
  pendingRestart = null;
  system.exit(0);
}

async function restart({
  removePortFile,
  proxyManager,
  projectRoot,
  port,
  system,
  request,
}) {
  let gwDir = process.env.PORTAL_LOCAL_GATEWAY_DIR || path.join(homedir(), '.local-gateway');
  mkdirSync(gwDir, {
    recursive: true,
  });
  assertActive(request);
  request.gateDir = mkdtempSync(path.join(gwDir, 'restart-'));
  let gate = path.join(request.gateDir, 'commit');
  let logFd = openSync(path.join(gwDir, 'restart.log'), 'a');
  let restartCommand = buildRestartCommand(request.gateDir, gate, projectRoot);
  // An activator started this process as one certain generation. The successor claims the next one.
  let env = { ...process.env };
  delete env.PORTAL_RUNTIME_GENERATION;
  delete env.PORTAL_RUNTIME_ACTIVATION;
  await spawnHelper({
    system,
    restartCommand,
    logFd,
    env,
    port,
    request,
  });
  assertActive(request);
  request.exitTimer = setTimeout(() => {
    void completeHandoff({
      request,
      gate,
      removePortFile,
      projectRoot,
      proxyManager,
      system,
    });
  }, EXIT_DELAY_MS);
}
