import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * A quarantine interrupted after the move and before the registry write leaves a trash entry whose manifest
 * names this path while the source is gone. Returns the quarantine record to adopt, or null when none is stranded.
 *
 * @param {{ id: string, path: string }} entry
 * @param {string} trashDir
 * @returns {Promise<null | { trashPath: string, retainUntil: number, quarantinedAt: number, bytes: number }>}
 */
export async function findStrandedTrash(entry, trashDir) {
  let names = await fs.readdir(trashDir).catch(() => []);
  for (let name of names.filter(item => item.startsWith(`${entry.id}-`))) {
    let manifest = await fs.readFile(path.join(trashDir, name, 'manifest.json'), 'utf-8').then(JSON.parse).catch(() => null);
    let payload = await fs.lstat(path.join(trashDir, name, 'payload')).catch(() => null);
    if (manifest && payload && path.resolve(manifest.source) === path.resolve(entry.path)
      && !(await fs.lstat(entry.path).catch(() => null))) {
      return {
        trashPath: manifest.trashPath,
        retainUntil: manifest.retainUntil,
        quarantinedAt: manifest.quarantinedAt,
        bytes: manifest.bytes,
      };
    }
  }
  return null;
}
