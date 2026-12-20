import fs from 'node:fs/promises';
import path from 'node:path';

import { git } from '../git-command.js';
import { resolveManagedLayout, resolveWorktreePath } from './layout.js';

/**
 * Creates a disposable git worktree at `<projectsRoot>/.agent-workspaces/worktrees/<projectId>/<taskId>`
 * on a new branch cut from `baseRef`. It never touches an existing path and never runs with a ref that
 * git could read as an option.
 *
 * @param {{ repoRoot: string, projectsRoot: string, projectId: string, taskId: string, branch: string, baseRef: string }} input
 * @returns {Promise<{ path: string, branch: string, baseRef: string }>}
 */
export async function createManagedWorktree({ repoRoot, projectsRoot, projectId, taskId, branch, baseRef }) {
  if (!path.isAbsolute(repoRoot || '')) throw new Error(`Repository root must be an absolute path, got "${repoRoot}"`);
  for (let [label, value] of [['Branch', branch], ['Base ref', baseRef]]) {
    if (!value || value.startsWith('-')) throw new Error(`${label} "${value}" is not a valid git ref`);
  }
  let worktreePath = resolveWorktreePath(resolveManagedLayout(projectsRoot), projectId, taskId);
  if (await fs.lstat(worktreePath).catch(() => null)) {
    throw new Error(`Managed worktree already exists at "${worktreePath}". Choose another task id or inspect it first`);
  }
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  let res = await git(['worktree', 'add', '-b', branch, worktreePath, baseRef], repoRoot, { timeout: 120_000 });
  if (!res.ok) {
    throw new Error(`git worktree add failed for branch "${branch}" from "${baseRef}": ${res.stderr.trim() || res.error?.message}`);
  }
  return { path: worktreePath, branch, baseRef };
}
