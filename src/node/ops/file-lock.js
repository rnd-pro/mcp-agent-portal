import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { takeLockFile } from '../../../packages/agent-pool-mcp/src/isolation/lock-file.js';

const HOST = os.hostname();
// A lock names its holder from the start; one without readable content was left by an unfinished writer.
const UNREADABLE_LOCK_MS = 10_000;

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
 * Take an exclusive lockfile without waiting. Dead local owners, unreadable holders after 10 seconds,
 * caller-rejected holders, and age-expired holders are broken first. Local filesystems only.
 * @param {string} lockPath
 * @param {object} [options]
 * @param {number} [options.staleMs]
 * @param {boolean} [options.expireLiveOwnerByAge] whether a live holder can expire by age
 * @param {Record<string, any>} [options.info] extra fields recorded with the holder
 * @param {(info: Record<string, any>) => boolean} [options.isStale] whether a live holder's lock is stale anyway
 * @returns {(() => void) | null} release function, or null when another live process holds the lock
 */
export function tryFileLock(lockPath, options = {}) {
  let staleMs = options.staleMs ?? 30_000;
  fs.mkdirSync(path.dirname(lockPath), {
    recursive: true,
  });
  return takeLockFile(lockPath, {
    ...options.info,
    pid: process.pid,
    host: HOST,
    acquiredAt: Date.now(),
  }, (info, ageMs) => {
    if (info === undefined) return ageMs > UNREADABLE_LOCK_MS;
    if (!Number.isInteger(info?.pid)) return true;
    if (info.host === HOST && !pidIsAlive(info.pid)) return true;
    if (options.isStale?.(info)) return true;
    return Date.now() - (info.acquiredAt || 0) > staleMs
      && (options.expireLiveOwnerByAge !== false || info.host !== HOST);
  });
}

/**
 * Run `fn` while holding the lockfile, waiting up to `timeoutMs` for it.
 * @template T
 * @param {string} lockPath
 * @param {() => T | Promise<T>} fn
 * @param {object} [options]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.staleMs]
 * @param {boolean} [options.expireLiveOwnerByAge]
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
