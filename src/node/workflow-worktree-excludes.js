import fs from 'node:fs/promises';
import path from 'node:path';
import { git } from './git-command.js';
import { PROJECT_GRAPH_CACHE_FILE } from './project-graph/technical-context.js';

// Local files of a worker that are never part of a card commit: the node_modules link and the cache file
// project-graph-mcp writes into every directory it scans. Applied both when a commit is reviewed and when
// it is committed, so the reviewed manifest and the committed manifest are the same set.
/**
 * @param {string} worktreePath
 * @returns {Promise<void>}
 */
export async function excludeLocalArtifacts(worktreePath) {
  await excludeInWorktree(worktreePath, 'node_modules');
  await excludeInWorktree(worktreePath, PROJECT_GRAPH_CACHE_FILE);
}

// Append an entry to a worktree's local git exclude file (idempotent, best-effort).
/**
 * @param {string} worktreePath
 * @param {string} entry
 * @returns {Promise<void>}
 */
export async function excludeInWorktree(worktreePath, entry) {
  let res = await git(['rev-parse', '--git-path', 'info/exclude'], worktreePath, { timeout: 5000 });
  let rel = res.ok ? res.stdout.trim() : '';
  if (!rel) return;
  let excludePath = path.isAbsolute(rel) ? rel : path.join(worktreePath, rel);
  try {
    let current = await fs.readFile(excludePath, 'utf-8').catch(() => '');
    if (current.split('\n').some(line => line.trim() === entry)) return;
    await fs.mkdir(path.dirname(excludePath), { recursive: true });
    await fs.appendFile(excludePath, `${current && !current.endsWith('\n') ? '\n' : ''}${entry}\n`);
  } catch {
    // best-effort: without the entry the artifact is only reported as a change, which the gate then shows
  }
}
