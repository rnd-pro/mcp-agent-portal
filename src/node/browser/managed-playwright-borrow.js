import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * @returns {string}
 */
export function browserSlotDirectory() {
  let user = os.userInfo();
  let key = crypto.createHash('sha256').update(`${os.hostname()}:${user.username}`).digest('hex');
  let temporary = process.platform === 'win32'
    ? path.join(user.homedir, 'AppData', 'Local', 'Temp') : '/tmp';
  let directory = path.join(fs.realpathSync(temporary), `portal-browser-slots-${key}`);
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  assertSlotDirectory(directory);
  return directory;
}

function assertSlotDirectory(directory) {
  let user = os.userInfo();
  if (user.uid < 0) throw new Error('Managed browser slot ownership cannot be verified on this platform.');
  let stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || fs.realpathSync(directory) !== directory
    || (user.uid >= 0 && (stat.uid !== user.uid || (stat.mode & 0o077) !== 0))) {
    throw new Error('Managed browser slots require a private, owned directory.');
  }
}

/**
 * @param {string} leaseId
 * @param {string} directory
 * @param {(...args: any[]) => (() => void)|null} tryFileLock
 * @param {AbortSignal} signal
 * @returns {Promise<() => void>}
 */
export async function acquireBrowserSlot(leaseId, directory, tryFileLock, signal) {
  let file = browserSlotPath(leaseId, directory);
  while (true) {
    signal.throwIfAborted();
    let release = tryFileLock(file, {
      staleMs: Number.MAX_SAFE_INTEGER,
      expireLiveOwnerByAge: false,
    });
    if (release) return release;
    await delay(25, undefined, { signal });
  }
}

/**
 * @param {string} leaseId
 * @param {string} directory
 * @returns {string}
 */
export function browserSlotPath(leaseId, directory) {
  if (typeof leaseId !== 'string' || !leaseId) throw new Error('A parent browser lease is required.');
  assertSlotDirectory(directory);
  let key = crypto.createHash('sha256').update(leaseId).digest('hex');
  return path.join(directory, `${key}.lock`);
}

/**
 * @param {{leaseId: string, directory: string}} slot
 * @param {(...args: any[]) => (() => void)|null} tryFileLock
 * @returns {boolean}
 */
export function browserSlotIsHeld(slot, tryFileLock) {
  let release = tryFileLock(browserSlotPath(slot.leaseId, slot.directory), {
    staleMs: Number.MAX_SAFE_INTEGER,
    expireLiveOwnerByAge: false,
  });
  if (!release) return true;
  release();
  return false;
}
