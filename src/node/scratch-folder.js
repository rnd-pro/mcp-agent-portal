import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isProcessAlive } from './ops/process.js';

const LEFTOVER_AGE = 3600_000;

// A killed process leaves its temporary folder. The name carries the process id of its owner. An id that another process
// uses again only keeps the folder longer; the age spares a folder that a child of a dead owner may still use.
async function removeLeftovers(prefix) {
  let names = await fs.readdir(os.tmpdir()).catch(() => []);
  for (let name of names) {
    let owner = name.startsWith(prefix) && name.slice(prefix.length).match(/^(\d+)-/);
    if (!owner || isProcessAlive(Number(owner[1]))) continue;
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
