import fs from 'node:fs/promises';
import path from 'node:path';

import { git } from '../git-command.js';
import { withinCopyLimit } from '../shared-copy/copy-limit.js';
import { resolveManagedLayout, resolveWorktreePath } from './layout.js';
import { prepareManagedLayout } from './managed-folders.js';

// A link on the way would put the copy, and everything written to it, outside the managed folder.
async function linkBelow(projectsRoot, dir) {
  let current = path.resolve(projectsRoot);
  for (let part of path.relative(current, dir).split(path.sep)) {
    current = path.join(current, part);
    if ((await fs.lstat(current).catch(() => null))?.isSymbolicLink()) return current;
  }
  return null;
}

/**
 * The free path `<projectsRoot>/.agent-workspaces/worktrees/<projectId>/<taskId>` for a new worktree, with the folders
 * above it. The projects root itself has to exist: a missing volume is not replaced by an empty folder.
 *
 * @param {{ projectsRoot: string, projectId: string, taskId: string }} input
 * @returns {Promise<string>}
 */
export async function prepareWorktreePath({ projectsRoot, projectId, taskId }) {
  let worktreePath = resolveWorktreePath(resolveManagedLayout(projectsRoot), projectId, taskId);
  let link = await linkBelow(projectsRoot, path.dirname(worktreePath));
  if (link) throw new Error(`Managed folder "${link}" is a link. Replace it with a folder, or set the other place as the root`);
  if (await fs.lstat(worktreePath).catch(() => null)) {
    throw new Error(`Managed worktree already exists at "${worktreePath}". Choose another task id or inspect it first`);
  }
  await prepareManagedLayout(projectsRoot);
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  return worktreePath;
}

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
  let worktreePath = await prepareWorktreePath({ projectsRoot, projectId, taskId });
  let limited = await withinCopyLimit(repoRoot, () => git(['worktree', 'add', '-b', branch, worktreePath, baseRef], repoRoot, { timeout: 120_000 }));
  if (limited.refusal !== null) throw new Error(`No worktree was made: ${limited.refusal}`);
  let res = limited.value;
  if (!res.ok) {
    throw new Error(`git worktree add failed for branch "${branch}" from "${baseRef}": ${res.stderr.trim() || res.error?.message}`);
  }
  return { path: worktreePath, branch, baseRef };
}
