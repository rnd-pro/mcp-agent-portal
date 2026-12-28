import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { admitInline, runUnderLease } from '../../../packages/agent-pool-mcp/src/capabilities/admission.js';
import { OperationLedger } from '../../../packages/agent-pool-mcp/src/operations/operation-ledger.js';
import { parentLease } from '../../../packages/agent-pool-mcp/src/operations/nested-lease.js';
import { readProcessTable } from '../../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { acquireBrowserSlot, browserSlotDirectory, browserSlotIsHeld } from './managed-playwright-borrow.js';

const OPERATION_PROFILE = 'browser';
const SESSION_RESOURCE = {
  id: 'managed-playwright',
  operationProfile: OPERATION_PROFILE,
  limits: {
    concurrency: 1,
    timeoutS: 86_400,
  },
};
const MAX_IDLE_TIMEOUT_MS = 86_400_000;
const DEFAULT_IDLE_TIMEOUT_MS = 900_000;
export const MANAGED_BROWSER_CLEANUP_TIMEOUT = 'MANAGED_BROWSER_CLEANUP_TIMEOUT';

/** @typedef {import('../../../packages/agent-pool-mcp/src/operations/process-identity.js').ProcessTable} AgentProcessTable */
/** @typedef {import('./types/managed-playwright.d.ts').ManagedPlaywrightSessionContext} ManagedSessionContext */
/** @typedef {import('./types/managed-playwright.d.ts').ManagedPlaywrightBrowser} ManagedBrowser */
/** @typedef {import('./types/managed-playwright.d.ts').ManagedPlaywrightBrowserSession} ManagedSession */
/**
 * @typedef {object} ManagedSessionReservation
 * @property {(callback: (signal: AbortSignal) => Promise<void>) => Promise<void|object>} run
 */

/**
 * @param {object} options
 * @param {string} options.installRoot
 * @param {(...args: any[]) => any} options.tryFileLock
 * @param {OperationLedger} [options.operations]
 * @param {() => AgentProcessTable} [options.readTable]
 * @param {typeof admitInline} [options.admit]
 * @param {typeof runUnderLease} [options.run]
 * @param {() => {leaseId: string, directory: string}|null} [options.borrowedAdmission]
 * @returns {{
 *   isInUse: () => boolean,
 *   reserve: (context?: ManagedSessionContext) => Promise<ManagedSessionReservation>,
 *   track: (browser: ManagedBrowser, signal: AbortSignal, idleTimeoutMs: number) => ManagedSession,
 *   closeAll: () => Promise<unknown[]>,
 * }}
 */
export function createManagedPlaywrightLeases({
  installRoot,
  tryFileLock,
  operations = new OperationLedger(),
  readTable = () => readProcessTable(),
  admit = admitInline,
  run = runUnderLease,
  borrowedAdmission,
}) {
  let activeBrowsers = new Map();
  let pendingAdmissions = new Set();
  let closeFailureListeners = new Set();
  let cleanupFailures = new Set();
  let reportCleanupFailure = error => {
    cleanupFailures.add(error);
    for (let listener of closeFailureListeners) listener(error);
  };
  return {
    isInUse: () => browserIsInUse(activeBrowsers, installRoot, tryFileLock),
    reserve: context => reserveBrowser({
      installRoot,
      tryFileLock,
      operations,
      readTable,
      admit,
      run,
      pendingAdmissions,
      reportCleanupFailure,
      borrowedAdmission,
      context,
    }),
    track: (browser, signal, idleTimeoutMs) => trackBrowser(
      activeBrowsers,
      browser,
      signal,
      idleTimeoutMs,
      closeFailureListeners,
    ),
    closeAll: () => closeManagedSessions(
      activeBrowsers, pendingAdmissions, closeFailureListeners, cleanupFailures,
    ),
  };
}

function browserIsInUse(activeBrowsers, installRoot, tryFileLock) {
  if (activeBrowsers.size) return true;
  if (!fs.existsSync(installRoot)) return false;
  return fs.readdirSync(installRoot).some(name => {
    if (!/^browser-[\w-]+\.lock$/.test(name)) return false;
    let file = path.join(installRoot, name);
    if (gatePinHasBorrower(file, tryFileLock)) return true;
    let release = tryFileLock(file, {
      staleMs: Number.MAX_SAFE_INTEGER,
    });
    if (!release) return true;
    release();
    return false;
  });
}

function gatePinHasBorrower(file, tryFileLock) {
  let holder;
  try {
    holder = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    if (error instanceof SyntaxError) return true;
    throw error;
  }
  let slot = holder.browserGate;
  if (!slot) return false;
  if (slot.slotDirectory !== browserSlotDirectory()) return true;
  return browserSlotIsHeld({
    leaseId: slot.leaseId,
    directory: slot.slotDirectory,
  }, tryFileLock);
}

function browserParent(operations, readTable) {
  let parent = parentLease(operations.read().operations, { pid: process.pid }, {
    table: readTable(),
    host: operations.host,
  }).parent;
  if (parent?.profile !== OPERATION_PROFILE || !parent.vector?.exclusive?.includes('browser:shared')) {
    return null;
  }
  if (parent.state !== 'running') throw new Error('The enclosing browser operation is no longer running.');
  return parent;
}

async function acquireParentSlot({
  borrowed,
  parent,
  borrowedAdmission,
  operations,
  readTable,
  tryFileLock,
  signal,
}) {
  let slot = borrowed ?? { leaseId: parent.leaseId, directory: browserSlotDirectory() };
  let release = await acquireBrowserSlot(slot.leaseId, slot.directory, tryFileLock, signal);
  try {
    signal.throwIfAborted();
    let current = borrowed ? borrowedAdmission() : browserParent(operations, readTable);
    if (current?.leaseId !== slot.leaseId || (borrowed && current.directory !== slot.directory)) {
      throw new Error('The enclosing browser operation ended while waiting for its session slot.');
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function grantedBrowserLease(admitted, context) {
  if (admitted.cancelled) {
    throw context.signal?.reason
      ?? new DOMException('Managed browser admission was cancelled.', 'AbortError');
  }
  if (!admitted.lease) throw new Error('Agent Pool did not grant managed browser capacity.');
  return admitted.lease;
}

function validateIdleTimeout(idleTimeoutMs) {
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 1 || idleTimeoutMs > MAX_IDLE_TIMEOUT_MS) {
    throw new Error(`Managed browser idle timeout must be from 1 to ${MAX_IDLE_TIMEOUT_MS}ms.`);
  }
}

function acquireInstallLock(installRoot, tryFileLock, borrowed) {
  if (borrowed) return () => {};
  let installLock = path.join(installRoot, `browser-${process.pid}-${randomUUID()}.lock`);
  let releaseInstall = tryFileLock(installLock, {
    staleMs: Number.MAX_SAFE_INTEGER,
  });
  if (!releaseInstall) throw new Error('Managed browser use could not be reserved.');
  return releaseInstall;
}

function linkCallerAbort(sourceSignal) {
  let controller = new AbortController();
  let callerAbort = () => controller.abort(sourceSignal.reason);
  if (sourceSignal?.aborted) callerAbort();
  else sourceSignal?.addEventListener('abort', callerAbort, {
    once: true,
  });
  return {
    controller,
    unlink: () => sourceSignal?.removeEventListener('abort', callerAbort),
  };
}

function createReservationState({
  installRoot,
  tryFileLock,
  operations,
  pendingAdmissions,
  reportCleanupFailure,
  borrowed,
  context,
}) {
  let releaseInstall = acquireInstallLock(installRoot, tryFileLock, borrowed);
  let {
    controller,
    unlink,
  } = linkCallerAbort(context.signal);
  let installReleased = false;
  let releaseSlot = null;
  let settlePending;
  let settled = new Promise(resolve => { settlePending = resolve; });
  let pendingFinished = false;
  let admissionSettled = false;
  let hostLease = null;
  let runState = 'available';
  let releaseInstallLock = () => {
    if (installReleased) return;
    installReleased = true;
    releaseInstall();
  };
  let finish = () => {
    if (pendingFinished) return;
    pendingFinished = true;
    unlink();
    pendingAdmissions.delete(pending);
    releaseSlot?.();
    releaseInstallLock();
    settlePending();
  };
  let cancel = async () => {
    controller.abort(new DOMException('Managed browser server is shutting down.', 'AbortError'));
    if (runState !== 'available') return;
    if (hostLease) {
      runState = 'finished';
      try {
        await operations.release(hostLease.leaseId, {
          exitReason: 'cancelled_waiting',
        }, hostLease.holder);
      } catch (error) {
        reportCleanupFailure(error);
        throw error;
      } finally {
        finish();
      }
    } else if (admissionSettled) {
      runState = 'finished';
      finish();
    }
  };
  let pending = {
    cancel,
    settled,
    isQueued: () => !admissionSettled,
  };
  pendingAdmissions.add(pending);
  return {
    signal: controller.signal,
    finish,
    cancel,
    setReleaseSlot: release => { releaseSlot = release; },
    setHostLease: lease => { hostLease = lease; },
    markSettled: () => { admissionSettled = true; },
    claimRun: () => {
      if (runState !== 'available') {
        throw new Error('Managed browser reservation can only run once.');
      }
      runState = 'running';
    },
  };
}

async function reserveBorrowedBrowser(state, {
  borrowed,
  parent,
  borrowedAdmission,
  operations,
  readTable,
  tryFileLock,
}) {
  let releaseSlot = await acquireParentSlot({
    borrowed,
    parent,
    borrowedAdmission,
    operations,
    readTable,
    tryFileLock,
    signal: state.signal,
  });
  state.setReleaseSlot(releaseSlot);
  state.signal.throwIfAborted();
  state.markSettled();
  return {
    run: callback => {
      state.claimRun();
      return Promise.resolve().then(() => callback(state.signal)).finally(state.finish);
    },
  };
}

async function reserveHostBrowser(state, {
  operations,
  readTable,
  admit,
  run,
  reportCleanupFailure,
  context,
}) {
  let admitted;
  try {
    admitted = await admit({
      operations,
      resource: SESSION_RESOURCE,
      key: `managed-playwright:${randomUUID()}`,
      labels: {
        project: context.project ?? 'agent-portal',
        taskId: context.taskId ?? null,
        runId: context.runId ?? null,
        label: 'managed browser session',
      },
      abort: state.signal,
      readTable,
    });
  } catch (error) {
    if (state.signal.aborted && error !== state.signal.reason) {
      reportCleanupFailure(error);
    }
    throw error;
  }
  let hostLease = grantedBrowserLease(admitted, context);
  state.setHostLease(hostLease);
  state.markSettled();
  if (state.signal.aborted) {
    await state.cancel();
    throw state.signal.reason;
  }
  return {
    run: callback => {
      state.claimRun();
      return run({
        operations,
        lease: hostLease,
        timeoutMs: MAX_IDLE_TIMEOUT_MS,
        abort: state.signal,
        run: callback,
      }).catch(error => {
        reportCleanupFailure(error);
        throw error;
      }).finally(state.finish);
    },
  };
}

async function reserveBrowser(deps) {
  let {
    operations,
    readTable,
    borrowedAdmission,
    context = {},
  } = deps;
  validateIdleTimeout(context.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
  let borrowed = borrowedAdmission?.() ?? null;
  let state = createReservationState({
    ...deps,
    borrowed,
    context,
  });
  try {
    let parent = borrowed ? null : browserParent(operations, readTable);
    if (borrowed || parent) {
      return await reserveBorrowedBrowser(state, {
        ...deps,
        borrowed,
        parent,
      });
    }
    return await reserveHostBrowser(state, {
      ...deps,
      context,
    });
  } catch (error) {
    state.finish();
    throw error;
  }
}

function trackBrowser(activeBrowsers, browser, signal, idleTimeoutMs, closeFailureListeners) {
  let controller = new AbortController();
  let ended = false;
  let closePromise = null;
  let idleTimer = null;
  let settleClosed;
  let closed = new Promise(resolve => { settleClosed = resolve; });
  let finish = () => {
    if (ended) return;
    ended = true;
    clearTimeout(idleTimer);
    signal.removeEventListener('abort', abort);
    activeBrowsers.delete(browser);
    controller.abort(new DOMException('Managed browser session ended.', 'AbortError'));
    settleClosed();
  };
  let close = () => {
    if (!closePromise) {
      closePromise = Promise.resolve().then(() => browser.close()).then(finish, error => {
        for (let listener of closeFailureListeners) listener(error);
        throw error;
      });
    }
    return closePromise;
  };
  let requestClose = () => { void close().catch(() => {}); };
  let abort = () => {
    controller.abort(signal.reason);
    requestClose();
  };
  let touch = () => {
    clearTimeout(idleTimer);
    if (!ended) idleTimer = setTimeout(requestClose, idleTimeoutMs);
    idleTimer?.unref?.();
  };
  activeBrowsers.set(browser, close);
  signal.addEventListener('abort', abort, { once: true });
  browser.once('disconnected', finish);
  touch();
  if (!ended && signal.aborted) abort();
  return {
    browser,
    signal: controller.signal,
    close,
    touch,
    closed,
  };
}

async function closeBrowsers(activeBrowsers, reportFailure) {
  await Promise.all([...activeBrowsers.values()].map(close => close().catch(reportFailure)));
}

async function closeManagedSessions(
  activeBrowsers, pendingAdmissions, closeFailureListeners, cleanupFailures,
) {
  let pending = [...pendingAdmissions];
  let failures = new Set();
  let timer;
  let reportFailure = error => {
    failures.add(error);
  };
  closeFailureListeners.add(reportFailure);
  let deadline = new Promise(resolve => {
    timer = setTimeout(() => {
      failures.add(Object.assign(
        new Error('Managed browser shutdown timed out; cleanup and ownership may remain pending.'),
        { code: MANAGED_BROWSER_CLEANUP_TIMEOUT },
      ));
      resolve();
    }, 5_000);
  });
  try {
    let shutdown = async () => {
      let queued = pending.filter(admission => admission.isQueued());
      let cancelling = pending.map(async admission => {
        try {
          await admission.cancel();
        } catch (error) {
          failures.add(error);
        }
      });
      let closing = closeBrowsers(activeBrowsers, reportFailure);
      await Promise.all(cancelling);
      await Promise.all(queued.map(admission => admission.settled));
      await closing;
      await Promise.all(pending.map(admission => admission.settled));
    };
    await Promise.race([shutdown(), deadline]);
    return [...new Set([...failures, ...cleanupFailures])];
  } finally {
    clearTimeout(timer);
    closeFailureListeners.delete(reportFailure);
  }
}
