import fs from 'node:fs';
import path from 'node:path';

import { writeJsonAtomic } from '../ops/file-lock.js';

/**
 * @typedef {{
 *   id: string,
 *   kind: 'worktree' | 'preview' | 'artifact' | 'cache',
 *   path: string,
 *   projectsRoot: string,
 *   projectId: string,
 *   taskId: string,
 *   cardId: string | null,
 *   agentId: string | null,
 *   host: string | null,
 *   ownerId: string,
 *   repoRoot: string | null,
 *   baseRef: string | null,
 *   pinned: boolean,
 *   reproducibleReadyForReview: boolean,
 *   sharedCache: boolean,
 *   registeredAt: number,
 *   quarantine: null | { trashPath: string, retainUntil: number, quarantinedAt: number }
 * }} RegistryEntry
 */

/**
 * The record of disposable environments the Portal created. Only entries listed here can be cleaned up:
 * a path that is not registered is never touched, whatever its location.
 *
 * @param {string} filePath
 * @returns {{ list: () => RegistryEntry[], get: (id: string) => RegistryEntry | undefined,
 *   upsert: (entry: RegistryEntry) => RegistryEntry, update: (id: string, patch: object) => RegistryEntry }}
 */
export function createRegistry(filePath) {
  function load() {
    if (!fs.existsSync(filePath)) return {};
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  }
  function save(entries) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeJsonAtomic(filePath, entries);
  }
  return {
    list: () => Object.values(load()),
    get: id => load()[id],
    upsert(entry) {
      let entries = load();
      entries[entry.id] = { pinned: false, quarantine: null, ...entries[entry.id], ...entry };
      save(entries);
      return entries[entry.id];
    },
    update(id, patch) {
      let entries = load();
      if (!entries[id]) throw new Error(`Unknown workspace "${id}". Registered: ${Object.keys(entries).join(', ') || 'none'}`);
      entries[id] = { ...entries[id], ...patch };
      save(entries);
      return entries[id];
    },
  };
}
