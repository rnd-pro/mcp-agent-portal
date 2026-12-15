import fs from 'node:fs/promises';
import path from 'node:path';

import { git } from '../git-command.js';
import { readWorktreeOwner } from '../workflow-worktree.js';

// Read-only: every git call here is a query, and --no-optional-locks keeps status from refreshing the index.
// Ownership comes from the owner marker in the worktree's git admin directory, never from the path.

/**
 * @param {string} repoRoot
 * @param {string} worktreePath
 * @param {string} baseRef
 * @returns {Promise<object>}
 */
export async function inspectCopy({ repoRoot, worktreePath, baseRef }) {
  let uncertainty = [];
  let status = await git(['--no-optional-locks', 'status', '--porcelain=v1', '--ignored=matching'], worktreePath, { timeout: 60_000 });
  if (!status.ok) uncertainty.push('status_unavailable');
  let lines = status.ok ? status.stdout.split('\n').filter(Boolean) : [];
  let counts = countStatusLines(lines);

  let head = await git(['rev-parse', 'HEAD'], worktreePath, { timeout: 5000 });
  let branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath, { timeout: 5000 });
  let unique = await uniqueCommits({ worktreePath, baseRef, uncertainty });
  let bytes = await sizeOf(worktreePath, uncertainty);
  let owner = await readWorktreeOwner(worktreePath);
  if (!owner) uncertainty.push('owner_unmarked');

  return {
    repoRoot,
    path: worktreePath,
    head: head.ok ? head.stdout.trim() : null,
    branch: branch.ok ? branch.stdout.trim() : null,
    owner,
    bytes,
    uniqueCommits: unique,
    ...counts,
    uncertainty,
  };
}

/**
 * @param {string[]} lines
 * @returns {{ dirtyEntries: number, untrackedEntries: number, ignoredEntries: number }}
 */
export function countStatusLines(lines) {
  let counts = { dirtyEntries: 0, untrackedEntries: 0, ignoredEntries: 0 };
  for (let line of lines) {
    if (line.startsWith('!! ')) counts.ignoredEntries += 1;
    else if (line.startsWith('?? ')) counts.untrackedEntries += 1;
    else counts.dirtyEntries += 1;
  }
  return counts;
}

async function uniqueCommits({ worktreePath, baseRef, uncertainty }) {
  if (!baseRef) {
    uncertainty.push('base_ref_missing');
    return null;
  }
  let res = await git(['--no-optional-locks', 'rev-list', '--count', `${baseRef}..HEAD`], worktreePath, { timeout: 10_000 });
  if (!res.ok) {
    uncertainty.push('base_ref_unresolved');
    return null;
  }
  return Number(res.stdout.trim());
}

async function sizeOf(root, uncertainty) {
  let total = 0;
  let pending = [root];
  while (pending.length) {
    let dir = pending.pop();
    let entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => {
      uncertainty.push('size_partial');
      return [];
    });
    for (let entry of entries) {
      let full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(full);
      } else {
        total += (await fs.lstat(full).catch(() => ({ size: 0 }))).size;
      }
    }
  }
  return total;
}
