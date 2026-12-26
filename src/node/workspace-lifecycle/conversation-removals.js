// The files side of removing packed conversations by age. Before the first archive goes, `<session>.removed.json` beside
// them says when and which ones; it counts only once they are gone. The oldest archive goes first, each before its record:
// after a kill at any point the last archive is whole, or the note is true.
import fs from 'node:fs';
import path from 'node:path';

import {
  conversationFolders, findConversation, SESSION_ID, takeLock,
} from '../../../packages/agent-pool-mcp/src/runner/conversation-files.js';
import { dropArchive, listArchives } from '../../../packages/agent-pool-mcp/src/runner/conversation-records.js';
import { writeJsonAtomic } from '../ops/file-lock.js';

/** @typedef {import('../../../packages/agent-pool-mcp/src/runner/conversation-files.js').Folders} Folders */
/** @typedef {import('../../../packages/agent-pool-mcp/src/runner/conversation-records.js').Archive} Archive */

const noteOf = (folders, sessionId) => path.join(folders.archive, `${sessionId}.removed.json`);

/**
 * Refuses anything but plain files of the session with their own names, directly in the archive folder.
 *
 * @param {Folders} folders
 * @param {string} sessionId
 * @param {Archive[]} archives
 */
function assertOwnFiles(folders, sessionId, archives) {
  let isPlain = (name) => {
    let stat = fs.lstatSync(path.join(folders.archive, name), { throwIfNoEntry: false });
    return !stat || stat.isFile();
  };
  let isOwn = SESSION_ID.test(sessionId) && fs.lstatSync(folders.archive).isDirectory()
    && isPlain(path.basename(noteOf(folders, sessionId)))
    && archives.every(({ stamp, file, record }) => {
      let name = `${sessionId}.${stamp}`;
      return Number.isSafeInteger(stamp)
        && file === path.join(folders.archive, `${name}.tar.zst`) && isPlain(`${name}.tar.zst`)
        && record === path.join(folders.archive, `${name}.json`) && isPlain(`${name}.json`);
    });
  if (!isOwn) throw new Error('something in its place is not a plain file of the archive');
}

function readNote(folders, sessionId) {
  try {
    let note = JSON.parse(fs.readFileSync(noteOf(folders, sessionId), 'utf8'));
    return Array.isArray(note?.stamps) && Number.isFinite(note.removedAt) ? note : null;
  } catch {
    return null;
  }
}

/**
 * Nothing else runs between the call and the removal of the first file, so what the caller has just checked still holds.
 *
 * @param {Folders} folders
 * @param {string} sessionId its lock is held by the caller
 * @param {Archive[]} archives all of the session, the oldest first
 * @param {{removedAt: number, hours: number}} reason
 */
export async function removeArchives(folders, sessionId, archives, reason) {
  assertOwnFiles(folders, sessionId, archives);
  writeJsonAtomic(noteOf(folders, sessionId), {
    ...reason,
    stamps: archives.map(({ stamp }) => stamp),
  }, { mode: 0o600 });
  for (let archive of archives) await dropArchive(archive);
}

/**
 * Drops the records a killed removal has left without their archives.
 *
 * @param {Folders} folders
 * @param {Archive[]} archives
 * @returns {Promise<Archive[]>} the others
 */
export async function finishRemovals(folders, archives) {
  let others = [];
  for (let archive of archives) {
    let isLeft = !archive.isThere && readNote(folders, archive.sessionId)?.stamps.includes(archive.stamp);
    let release = isLeft ? takeLock(folders, archive.sessionId) : null;
    if (!release) {
      others.push(archive);
      continue;
    }
    try {
      assertOwnFiles(folders, archive.sessionId, [archive]);
      await dropArchive(archive);
    } catch (error) {
      console.error(`[workspace-lifecycle] the record of removed conversation ${archive.sessionId} stays: ${error.message}`);
      others.push(archive);
    } finally {
      release();
    }
  }
  return others;
}

/**
 * What a start is told that asks for a conversation this rule has removed.
 *
 * @param {string} sessionId
 * @param {Folders} [folders]
 * @returns {Promise<string|null>} null when it was not removed, or is there again
 */
export async function removalNotice(sessionId, folders = conversationFolders()) {
  let note = SESSION_ID.test(sessionId) ? readNote(folders, sessionId) : null;
  if (!note) return null;
  let archives = await listArchives(folders.archive, sessionId);
  if (archives.some(({ isThere, stamp }) => isThere || !note.stamps.includes(stamp))) return null;
  if (await findConversation(folders.projects, sessionId)) return null;
  return `[Session] The saved conversation ${sessionId} was removed on ${new Date(note.removedAt).toISOString()} by the ${note.hours}-hour rule for finished work. This is a fresh session without its messages; the card, its results and its reports are still there.`;
}
