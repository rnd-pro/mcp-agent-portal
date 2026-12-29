import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withFileLock, tryFileLock } from '../ops/file-lock.js';

const LOCK_OPTIONS = {
  timeoutMs: 10_000,
  staleMs: 30 * 60_000,
  expireLiveOwnerByAge: false,
};

/**
 * @param {string} installRoot
 * @returns {void}
 */
export function assertManagedStorage(installRoot) {
  for (let directory of [
    path.dirname(installRoot),
    installRoot,
  ]) {
    let stat = fs.lstatSync(directory, {
      throwIfNoEntry: false,
    });
    if (!stat) return;
    if (!stat.isDirectory()) {
      throw new Error('Managed Playwright requires dedicated directories without links.');
    }
  }
  for (let entry of fs.readdirSync(installRoot, {
    withFileTypes: true,
  })) {
    if (entry.isSymbolicLink()) {
      throw new Error('Managed Playwright storage contains a redirected entry.');
    }
  }
}

/**
 * @param {object} config
 * @param {string} config.installRoot
 * @param {() => boolean} config.isInUse
 * @param {() => void} config.recover
 * @returns {(
 *   operation: () => Promise<any>,
 *   options?: { requireUnused?: boolean, signal?: AbortSignal }
 * ) => Promise<any>}
 */
export function createManagedPlaywrightLock({
  installRoot,
  isInUse,
  recover,
}) {
  return async function withManagedLock(operation, {
    requireUnused = false,
    signal,
  } = {}) {
    assertManagedStorage(installRoot);
    let lockPath = path.join(installRoot, 'provision.lock');
    let protectedOperation = async () => {
      let inUse = isInUse();
      if (inUse && requireUnused) {
        throw new Error(
          'Managed Playwright is in use. Stop its browser operation before changing installation files.',
        );
      }
      if (!inUse) recover();
      return operation();
    };
    if (!signal) return withFileLock(lockPath, protectedOperation, LOCK_OPTIONS);
    let deadline = Date.now() + LOCK_OPTIONS.timeoutMs;
    signal.throwIfAborted();
    let release = tryFileLock(lockPath, LOCK_OPTIONS);
    while (!release) {
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for managed Playwright provisioning.');
      }
      await delay(10, undefined, {
        signal,
      });
      release = tryFileLock(lockPath, LOCK_OPTIONS);
    }
    try {
      signal.throwIfAborted();
      return await protectedOperation();
    } finally {
      release();
    }
  };
}
