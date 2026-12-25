import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const LEFTOVER_AGE = 3600_000;

// Only a process id the system knows to be free counts as ended, so 0 and an impossible number do not.
function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

/**
 * @param {string} name the name of a scratch folder
 * @param {string} prefix
 * @returns {boolean} whether the process that made it has ended
 */
export function hasEndedOwner(name, prefix) {
  let owner = name.startsWith(prefix) && name.slice(prefix.length).match(/^(\d+)-/);
  return Boolean(owner) && !isRunning(Number(owner[1]));
}

// A killed process leaves its temporary folder. The name carries the process id of its owner. An id that another process
// uses again only keeps the folder longer; the age spares a folder that a child of a dead owner may still use.
async function removeLeftovers(prefix) {
  let names = await fs.readdir(os.tmpdir()).catch(() => []);
  for (let name of names) {
    if (!hasEndedOwner(name, prefix)) continue;
    let dir = path.join(os.tmpdir(), name);
    let stat = await fs.lstat(dir).catch(() => null);
    if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || Date.now() - stat.mtimeMs < LEFTOVER_AGE) continue;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Removes the folders of this kind that ended processes left and makes a new one. The caller removes it after use.
 * @param {string} prefix
 * @returns {Promise<string>}
 */
export async function makeScratchFolder(prefix) {
  await removeLeftovers(prefix);
  return fs.mkdtemp(path.join(os.tmpdir(), `${prefix}${process.pid}-`));
}

/**
 * Removes a folder after use. A failure is only logged, so that it never replaces the outcome of the work.
 * @param {string} dir
 * @returns {Promise<void>}
 */
export async function removeScratchFolder(dir) {
  await fs.rm(dir, { recursive: true, force: true }).catch(error => {
    // The message names a path inside, which can hold the token of a private link.
    console.warn(`[scratch-folder] cannot remove ${path.basename(dir)}: ${error.code}`);
  });
}
