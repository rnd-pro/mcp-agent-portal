// Empty folders that saved conversations leave behind: the side folder of a session without a conversation, and a project
// folder without any. Only `rmdir` is used, which refuses a folder with something in it.
import fs from 'node:fs/promises';
import path from 'node:path';

import { ignoreMissing, SESSION_ID } from '../../../packages/agent-pool-mcp/src/runner/conversation-files.js';
import { listArchives } from '../../../packages/agent-pool-mcp/src/runner/conversation-records.js';
import { createPacer } from './sliced.js';

async function removeEmpty(dir) {
  try {
    await fs.rmdir(dir);
    return true;
  } catch (error) {
    if (['ENOTEMPTY', 'EEXIST', 'ENOENT', 'ENOTDIR'].includes(error.code)) return false;
    throw error;
  }
}

async function readOldFolder(dir, before) {
  let stat = await fs.lstat(dir).catch(ignoreMissing);
  return stat?.isDirectory() && stat.mtimeMs <= before ? await fs.readdir(dir, { withFileTypes: true }).catch(ignoreMissing) : null;
}

// The CLI makes `tool-results` before it has a result to put there.
async function removeSideFolder(dir, before) {
  let inner = await readOldFolder(dir, before);
  if (!inner) return false;
  for (let entry of inner) {
    let isEmpty = entry.isDirectory() && (await readOldFolder(path.join(dir, entry.name), before))?.length === 0;
    if (!isEmpty) return false;
  }
  for (let { name } of inner) if (!await removeEmpty(path.join(dir, name))) return false;
  return removeEmpty(dir);
}

/**
 * @param {import('../../../packages/agent-pool-mcp/src/runner/conversation-archive.js').Folders} folders
 * @param {object} options
 * @param {(sessionId: string) => boolean} options.isOver whether it was a run of a card, and that has ended
 * @param {number} options.before folders that changed later stay
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<number>} how many were removed
 */
export async function removeEmptyFolders(folders, { isOver, before, signal }) {
  let removed = 0;
  let pace = createPacer();
  let packed = null;
  for (let project of await fs.readdir(folders.projects, { withFileTypes: true }).catch(ignoreMissing) ?? []) {
    if (!project.isDirectory()) continue;
    let dir = path.join(folders.projects, project.name);
    let isOld = Boolean(await readOldFolder(dir, before));
    let entries = await fs.readdir(dir, { withFileTypes: true }).catch(ignoreMissing) ?? [];
    let names = new Set(entries.map(entry => entry.name));
    for (let entry of entries) {
      if (signal?.aborted) return removed;
      await pace();
      if (!entry.isDirectory() || !SESSION_ID.test(entry.name) || names.has(`${entry.name}.jsonl`)) continue;
      packed ??= await listArchives(folders.archive);
      let isKnown = isOver(entry.name.toLowerCase()) || packed.some(({ sessionId }) => sessionId === entry.name);
      if (isKnown && await removeSideFolder(path.join(dir, entry.name), before)) removed += 1;
    }
    if (entries.length || !isOld) continue;
    packed ??= await listArchives(folders.archive);
    if (packed.some(({ manifest }) => manifest?.project === project.name) && await removeEmpty(dir)) removed += 1;
  }
  return removed;
}
