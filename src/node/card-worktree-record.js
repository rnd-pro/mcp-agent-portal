// What Git keeps about the worktree of a card in the shared repository: the marks of the board, and the record that is
// left when the folder is gone. A folder that cannot be seen may be on a volume that is not connected now.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { escapeShellArg } from '../../packages/agent-pool-mcp/src/runner/ssh.js';
import { commonGitDir } from './card-worktree-location.js';
import { git } from './git-command.js';
import { REPOSITORY_COPIES_DIR_NAME } from './workspace-lifecycle/layout.js';
import { unreferencedCommit } from './worktree-changes.js';
import { storedSubmoduleWork } from './worktree-submodules.js';

const OWNER_MARKER = 'agent-portal-owner';
const BASE_MARKER = 'agent-portal-base.json';

/**
 * The worktree's own git admin dir (`<repo>/.git/worktrees/<name>`): never part of any checkout, so a mark there cannot
 * be committed.
 * @param {string} worktreePath
 * @returns {Promise<string|null>}
 */
export async function worktreeAdminDir(worktreePath) {
  let res = await git(['rev-parse', '--absolute-git-dir'], worktreePath, { timeout: 5000 });
  return res.ok ? res.stdout.trim() || null : null;
}

// Whole or not at all: a mark cut short would make the worktree someone else's.
async function writeMark(file, content) {
  if (await fs.readFile(file, 'utf-8').catch(() => null) === content) return;
  let partial = `${file}.${randomUUID()}`;
  try {
    await fs.writeFile(partial, content);
    await fs.rename(partial, file);
  } catch {
    await fs.rm(partial, { force: true }).catch(() => {});
  }
}

/**
 * Records the installation that made a worktree, and the checkout and ref it was cut from.
 * @param {string} worktreePath
 * @param {{ owner: string, repoRoot: string, baseRef: string|null }} marks
 * @returns {Promise<void>}
 */
export async function markWorktree(worktreePath, { owner, repoRoot, baseRef }) {
  let adminDir = await worktreeAdminDir(worktreePath);
  if (!adminDir) return;
  let base = {
    repoRoot: path.resolve(repoRoot),
    baseRef,
  };
  await writeMark(path.join(adminDir, OWNER_MARKER), `${owner}\n`);
  await writeMark(path.join(adminDir, BASE_MARKER), `${JSON.stringify(base)}\n`);
}

/**
 * @param {string|null} adminDir
 * @returns {Promise<string|null>}
 */
export async function readOwnerMarker(adminDir) {
  if (!adminDir) return null;
  let owner = await fs.readFile(path.join(adminDir, OWNER_MARKER), 'utf-8').catch(() => '');
  return owner.trim() || null;
}

/**
 * @param {string} worktreePath
 * @returns {Promise<string|null>} the installation that provisioned the checkout, if marked
 */
export async function readWorktreeOwner(worktreePath) {
  return readOwnerMarker(await worktreeAdminDir(worktreePath));
}

/**
 * @param {string|null} adminDir
 * @returns {Promise<{ repoRoot: string, baseRef: string|null }|null>} null when no base was recorded
 */
export async function readBaseMarker(adminDir) {
  if (!adminDir) return null;
  let base = await fs.readFile(path.join(adminDir, BASE_MARKER), 'utf-8').then(JSON.parse).catch(() => null);
  return typeof base?.repoRoot === 'string' ? base : null;
}

/**
 * The topmost folder on the way to a worktree that is not there. The folder a repository holds its copies in does not
 * count: the repository itself is there.
 * @param {string} worktreePath
 * @returns {Promise<string|null>}
 */
export async function missingFolderAbove(worktreePath) {
  let missing = null;
  let dir = path.dirname(worktreePath);
  while (dir !== path.dirname(dir) && !await fs.stat(dir).catch(() => null)) {
    missing = dir;
    dir = path.dirname(dir);
  }
  return missing && path.basename(missing) !== REPOSITORY_COPIES_DIR_NAME ? missing : null;
}

async function recordDirOf(repoRoot, worktreePath) {
  let common = await commonGitDir(repoRoot);
  if (!common) return null;
  let records = path.join(common, 'worktrees');
  for (let name of await fs.readdir(records).catch(() => [])) {
    let dir = path.join(records, name);
    let link = await fs.readFile(path.join(dir, 'gitdir'), 'utf-8').catch(() => '');
    if (link && path.dirname(path.resolve(dir, link.trim())) === worktreePath) return dir;
  }
  return null;
}

/**
 * Why the record of a worktree whose folder is gone must stay, or null when nothing is lost with it.
 * @param {{ repoRoot: string, worktreePath: string, owner: string|null }} input `worktreePath` as Git lists it
 * @returns {Promise<string|null>} a command that helps is the last line
 */
export async function staleRecordHold({ repoRoot, worktreePath, owner }) {
  let adminDir = await recordDirOf(repoRoot, worktreePath);
  if (!adminDir) return `the Git record of the missing worktree ${worktreePath} was not found`;
  try {
    let commit = await unreferencedCommit(adminDir);
    if (commit) {
      return `the worktree ${worktreePath} is gone, but commit ${commit} made in it is on no branch or tag. Make a branch for it, then retry`;
    }
    let held = await storedSubmoduleWork({ worktreePath, adminDir, repoRoot });
    if (held) return `the worktree ${worktreePath} is gone, but its Git record still has work: ${held}`;
  } catch (error) {
    return `the Git record of the missing worktree ${worktreePath} cannot be checked: ${error.message}`;
  }
  if (await readOwnerMarker(adminDir) === owner) return null;
  let command = ['-C', repoRoot, 'worktree', 'remove', worktreePath].map(escapeShellArg).join(' ');
  return `the Git record of the missing worktree ${worktreePath} has missing or different ownership. It holds no work that is nowhere else. If no other installation uses it, run this command, then retry:\ngit ${command}`;
}

/**
 * Removes the record of one worktree whose folder is gone. Git refuses a locked one.
 * @param {string} repoRoot
 * @param {string} worktreePath
 * @returns {Promise<string|null>} why it is still there, or null
 */
export async function removeStaleRecord(repoRoot, worktreePath) {
  let removal = await git(['worktree', 'remove', worktreePath], repoRoot, { timeout: 60_000 });
  return removal.ok ? null : `git kept the record of the missing worktree ${worktreePath}: ${(removal.stderr || removal.stdout).trim()}`;
}
