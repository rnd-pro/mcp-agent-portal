// The lock of one desktop handover: its helper, an offline recovery and the running backend exclude each other. Copied
// beside the recovery helper: only Node.js built-ins.
import fs from 'node:fs';
import path from 'node:path';

import { processState, readIdentity } from './desktop-process.js';

/**
 * @typedef {object} HelperLockHolder
 * @property {string} file
 * @property {number|null} pid null when the lock names none
 * @property {'running'|'gone'|'unknown'} state `gone` is a proof
 * @property {string} text what a person needs to look at it
 */

/** A lock of an earlier version holds the PID alone: without a start time only an unused PID proves the end. */
function holderOf(file) {
  let stat = fs.statSync(file);
  let owner = null;
  try {
    let value = JSON.parse(fs.readFileSync(file, 'utf8'));
    owner = typeof value === 'number' ? { pid: value } : value;
  } catch (error) {
    if (error.code) throw error;
  }
  let pid = Number.isSafeInteger(owner?.pid) && owner.pid > 0 ? owner.pid : null;
  let minutes = Math.max(0, Math.round((Date.now() - stat.mtimeMs) / 60_000));
  return {
    file,
    pid,
    inode: stat.ino,
    state: pid === null ? 'unknown' : processState({
      pid,
      startedAt: Number.isFinite(owner.startedAt) ? owner.startedAt : NaN,
      name: owner.name,
    }),
    text: `${file} (PID ${pid ?? 'unreadable'}, ${minutes} min old)`,
  };
}

/**
 * @param {string} workDir
 * @returns {HelperLockHolder|null} null without a lock
 */
export function helperLockHolder(workDir) {
  try {
    return holderOf(path.join(workDir, 'helper.lock'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function removeEnded({ file, inode }) {
  let aside = `${file}.${process.pid}`;
  // Only one process can move it. What it moved can be the lock another one has just taken.
  fs.renameSync(file, aside);
  if (fs.statSync(aside).ino !== inode) fs.linkSync(aside, file);
  fs.unlinkSync(aside);
}

/** @returns {boolean} false when the lock exists */
function create(file) {
  let own = `${file}.${process.pid}`;
  fs.writeFileSync(own, JSON.stringify(readIdentity(process.pid) ?? { pid: process.pid }), { mode: 0o600 });
  try {
    // A link shows the lock only with its content.
    fs.linkSync(own, file);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  } finally {
    fs.unlinkSync(own);
  }
}

/**
 * Take the lock without waiting. One whose process is proven gone is removed first; any other stays.
 * @param {string} workDir
 * @returns {{release: (() => void)|null, removed: HelperLockHolder|null, holder: HelperLockHolder|null}} no `release`: `holder` has the lock
 */
export function takeHelperLock(workDir) {
  let file = path.join(workDir, 'helper.lock');
  let release = () => fs.unlinkSync(file);
  let removed = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (create(file)) {
      return {
        release,
        removed,
        holder: null,
      };
    }
    try {
      let holder = holderOf(file);
      if (holder.state !== 'gone' || attempt > 0) {
        return {
          release: null,
          removed,
          holder,
        };
      }
      removeEnded(holder);
      removed = holder;
    } catch (error) {
      // Its holder has just ended, or another process removed it.
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return {
    release: null,
    removed,
    holder: null,
  };
}
