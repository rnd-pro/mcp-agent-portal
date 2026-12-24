import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOST = os.hostname();

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * The holder record of a lockfile: pid, host, acquiredAt and the caller's own fields.
 * @param {string} lockPath
 * @returns {Record<string, any> | null} null when there is no readable lock
 */
export function readLockInfo(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return null;
  }
}

function lockIsStale(lockPath, staleMs, isStale) {
  let info = readLockInfo(lockPath);
  if (!info) return false;
  if (!Number.isInteger(info.pid)) return true;
  if (info.host === HOST && !pidIsAlive(info.pid)) return true;
  if (isStale?.(info)) return true;
  return Date.now() - (info.acquiredAt || 0) > staleMs;
}

// Renaming the stale lock aside first means only one racer breaks it.
function breakStaleLock(lockPath, staleMs, isStale) {
  if (!lockIsStale(lockPath, staleMs, isStale)) return;
  let asidePath = `${lockPath}.broken.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockPath, asidePath);
    fs.unlinkSync(asidePath);
  } catch {
    // Another process broke or released it first.
  }
}

function createLockFile(lockPath, info) {
  try {
    let fd = fs.openSync(lockPath, 'wx');
    try {
      fs.writeSync(fd, JSON.stringify({
        ...info,
        pid: process.pid,
        host: HOST,
        acquiredAt: Date.now(),
      }));
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  }
}

/**
 * Take an O_EXCL lockfile without waiting. A lock left by a dead process on this host, or one older
 * than `staleMs`, or one the caller's `isStale` rejects, is broken first. Local filesystems only.
 * @param {string} lockPath
 * @param {object} [options]
 * @param {number} [options.staleMs]
 * @param {Record<string, any>} [options.info] extra fields recorded with the holder (see readLockInfo)
 * @param {(info: Record<string, any>) => boolean} [options.isStale] whether a live holder's lock is stale anyway
 * @returns {(() => void) | null} release function, or null when another live process holds the lock
 */
export function tryFileLock(lockPath, options = {}) {
  let staleMs = options.staleMs ?? 30_000;
  fs.mkdirSync(path.dirname(lockPath), {
    recursive: true,
  });
  if (!createLockFile(lockPath, options.info)) {
    breakStaleLock(lockPath, staleMs, options.isStale);
    if (!createLockFile(lockPath, options.info)) return null;
  }
  return () => {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Already released or broken as stale.
    }
  };
}

/**
 * Run `fn` while holding the lockfile, waiting up to `timeoutMs` for it.
 * @template T
 * @param {string} lockPath
 * @param {() => T | Promise<T>} fn
 * @param {object} [options]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.staleMs]
 * @returns {Promise<T>}
 */
export async function withFileLock(lockPath, fn, options = {}) {
  let deadline = Date.now() + (options.timeoutMs ?? 5_000);
  let release = tryFileLock(lockPath, options);
  while (!release) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock ${lockPath}`);
    await new Promise(resolve => setTimeout(resolve, 10));
    release = tryFileLock(lockPath, options);
  }
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * Synchronous `withFileLock` for short critical sections in synchronous code; waits by blocking the thread.
 * @template T
 * @param {string} lockPath
 * @param {() => T} fn
 * @param {object} [options]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.staleMs]
 * @returns {T}
 */
export function withFileLockSync(lockPath, fn, options = {}) {
  let deadline = Date.now() + (options.timeoutMs ?? 5_000);
  let release = tryFileLock(lockPath, options);
  while (!release) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock ${lockPath}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    release = tryFileLock(lockPath, options);
  }
  try {
    return fn();
  } finally {
    release();
  }
}

/**
 * Write JSON atomically (tmp file + rename). A failed write leaves no tmp file behind.
 * @param {string} filePath
 * @param {unknown} value
 * @param {{ mode?: number, dirMode?: number }} [options] permissions for a private file and its new directory
 */
export function writeJsonAtomic(filePath, value, options = {}) {
  fs.mkdirSync(path.dirname(filePath), {
    recursive: true,
    ...(options.dirMode ? { mode: options.dirMode } : {}),
  });
  let tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), options.mode ? { mode: options.mode } : undefined);
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // The write failure is the one to report.
    }
    throw error;
  }
}
