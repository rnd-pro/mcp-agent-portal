import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Content identity of a directory tree: names, types, link targets and file bytes. Symbolic links are
 * recorded as their target and never followed, so a link cannot pull outside content into the digest.
 *
 * @param {string} root
 * @returns {Promise<{ digest: string, bytes: number, fileCount: number }>}
 */
export async function digestTree(root) {
  let hash = createHash('sha256');
  let totals = { bytes: 0, fileCount: 0 };
  await walk(root, '', hash, totals);
  return { digest: hash.digest('hex'), bytes: totals.bytes, fileCount: totals.fileCount };
}

async function walk(root, relative, hash, totals) {
  let entries = await fs.readdir(path.join(root, relative), { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : 1));
  for (let entry of entries) {
    let rel = path.posix.join(relative, entry.name);
    let full = path.join(root, rel);
    if (entry.isDirectory()) {
      hash.update(`d:${rel}\n`);
      await walk(root, rel, hash, totals);
    } else if (entry.isSymbolicLink()) {
      hash.update(`l:${rel}->${await fs.readlink(full)}\n`);
    } else {
      let content = await fs.readFile(full);
      hash.update(`f:${rel}:${content.length}\n`);
      hash.update(content);
      totals.bytes += content.length;
      totals.fileCount += 1;
    }
  }
}
