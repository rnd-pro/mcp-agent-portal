import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

import { hasRoomFor } from '../../../packages/agent-pool-mcp/src/runner/conversation-archive.js';

const NORMAL_LEVEL = 1;
// The share of the last ten seconds in which some process waited for memory.
const STALLED_PERCENT = 10;

const PRESSURE = {
  darwin: async () => {
    let { stdout } = await promisify(execFile)('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeout: 5000 });
    return Number(stdout.trim()) > NORMAL_LEVEL;
  },
  linux: async () => {
    let text = await fs.readFile('/proc/pressure/memory', 'utf8').catch(() => '');
    return Number(/some avg10=([\d.]+)/.exec(text)?.[1] ?? 0) >= STALLED_PERCENT;
  },
};

/**
 * Why no conversation may be packed now, or null. Asked without blocking the caller.
 *
 * @param {import('../../../packages/agent-pool-mcp/src/runner/conversation-archive.js').Folders} folders
 * @param {number} bytes the size of the conversation
 * @param {object} [host]
 * @param {(() => Promise<boolean>)} [host.isUnderPressure]
 * @param {(dir: string) => Promise<number>} [host.freeBytes]
 * @returns {Promise<string|null>}
 */
export async function packingRefusal(folders, bytes, { isUnderPressure = PRESSURE[process.platform], freeBytes } = {}) {
  try {
    if (await isUnderPressure?.()) return 'the host is short of memory';
  } catch (error) {
    return `the memory pressure of the host cannot be read: ${error.message}`;
  }
  let dir = existsSync(folders.archive) ? folders.archive : folders.projects;
  return await hasRoomFor(dir, bytes, freeBytes) ? null : 'the disk has too little free space for the archive';
}
