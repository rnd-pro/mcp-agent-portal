// The limit on copies of a repository: its main checkout and one shared copy. The common Git folder says whether the limit
// is in force, so that every place of the Portal that adds a worktree asks the same question without knowing the project.
import fs from 'node:fs/promises';
import path from 'node:path';

import { commonGitDir } from '../card-worktree-location.js';
import { git } from '../git-command.js';
import { withFileLock } from '../ops/file-lock.js';

export const MAX_COPIES = 2;
export const SHARED_BRANCH = 'agent-portal-shared';

const LIMIT_FILE = 'agent-portal-copy-limit.json';
const CREATION_LOCK = 'agent-portal-copies.lock';
const CREATION_WAIT_MS = 180_000;
const STALE_MS = 30 * 60_000;

/**
 * Every checkout Git lists for a repository, the main one first. A record whose folder is gone counts too.
 * @param {string} repoRoot
 * @returns {Promise<{ path: string, branch: string|null, head: string|null }[]>}
 */
export async function copiesOf(repoRoot) {
  let list = await git(['worktree', 'list', '--porcelain', '-z'], repoRoot, { timeout: 10_000 });
  if (!list.ok) throw new Error(`the copies of ${repoRoot} cannot be listed: ${list.stderr.trim()}`);
  return list.stdout.split('\0\0').filter(Boolean).map(record => {
    let fields = Object.fromEntries(record.split('\0').filter(Boolean).map(line => {
      let space = line.indexOf(' ');
      return space === -1 ? [line, ''] : [line.slice(0, space), line.slice(space + 1)];
    }));
    return {
      path: fields.worktree,
      branch: fields.branch?.replace(/^refs\/heads\//, '') ?? null,
      head: fields.HEAD ?? null,
    };
  });
}

/**
 * Puts the limit of a repository in force, or ends it.
 * @param {string} repoRoot
 * @param {boolean} on
 * @returns {Promise<void>}
 */
export async function setCopyLimit(repoRoot, on) {
  let common = await commonGitDir(repoRoot);
  if (!common) return;
  let file = path.join(common, LIMIT_FILE);
  if (!on) await fs.rm(file, { force: true });
  else if (!await isLimited(common)) await fs.writeFile(file, `${JSON.stringify({ limit: MAX_COPIES })}\n`);
}

async function isLimited(common) {
  return fs.access(path.join(common, LIMIT_FILE)).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

/**
 * Runs `create`, which adds one worktree, unless the repository is at its limit. One at a time for a limited repository,
 * so two creations cannot both find room. The shared copy is always allowed: it is what the others work in.
 * @template T
 * @param {string} repoRoot
 * @param {() => Promise<T>} create
 * @param {{ isShared?: boolean }} [options]
 * @returns {Promise<{ refusal: string } | { refusal: null, value: T }>}
 */
export async function withinCopyLimit(repoRoot, create, { isShared = false } = {}) {
  let common = await commonGitDir(repoRoot);
  if (!common || !isShared && !await isLimited(common)) return { refusal: null, value: await create() };
  return withFileLock(path.join(common, CREATION_LOCK), async () => {
    let copies = isShared ? [] : await copiesOf(repoRoot);
    // The place of the shared copy is kept for it, also before the first card made it.
    let count = copies.length + (isShared || copies.some(copy => copy.branch === SHARED_BRANCH) ? 0 : 1);
    if (count >= MAX_COPIES) {
      return {
        refusal: `the repository ${repoRoot} works with one shared copy and has ${copies.length} of at most ${MAX_COPIES} checkouts, so no other copy is made`,
      };
    }
    return { refusal: null, value: await create() };
  }, { timeoutMs: CREATION_WAIT_MS, staleMs: STALE_MS });
}
