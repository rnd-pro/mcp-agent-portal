// What a checkout holds beyond its commits. Every answer decides about a removal, so a check that cannot see everything fails.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { plainGit } from './git-command.js';

const ARGS_PER_CALL = 200;

function lines(result) {
  return result.stdout.split('\0').filter(Boolean);
}

/**
 * The lines of `git status`. A warning means that Git left something out, for example a folder it may not open.
 * @param {string} checkout
 * @param {string[]} [options]
 * @returns {Promise<string[]>}
 */
export async function statusLines(checkout, options = []) {
  // Include nested work even when the repository hides it with submodule.<name>.ignore.
  let status = await plainGit([
    '-c', 'advice.graftFileDeprecated=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none', ...options,
  ], checkout, { timeout: 30_000 });
  let problem = status.stderr.trim();
  if (!status.ok || problem) throw new Error(`git status cannot read all of ${checkout}: ${problem || 'it failed'}`);
  return lines(status);
}

async function isAbsent(file) {
  try {
    await fs.lstat(file);
    return false;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return true;
    throw error;
  }
}

/**
 * The first tracked file with an index flag (assume-unchanged, skip-worktree) that differs from the index. `git status`
 * takes such a file for unchanged. A file that a sparse checkout left out holds nothing.
 * @param {string} checkout
 * @returns {Promise<string|null>}
 */
export async function hiddenChange(checkout) {
  let run = async (args, env = null) => {
    let result = await plainGit(args, checkout, { timeout: 30_000, env });
    if (!result.ok) throw new Error(`git ${args[0]} failed in ${checkout}: ${result.stderr.trim()}`);
    return lines(result);
  };
  let present = new Set();
  for (let line of await run(['ls-files', '-v', '-z'])) {
    let [flag, name] = [line[0], line.slice(2)];
    if (flag !== 'S' && flag === flag.toUpperCase()) continue;
    if (!await isAbsent(path.join(checkout, name))) present.add(name);
    else if (flag.toUpperCase() !== 'S') return name;
  }
  if (!present.size) return null;
  let entries = (await run(['ls-files', '-s', '-z'])).flatMap((line) => {
    let [, mode, object, name] = line.match(/^(\d+) (\w+) \d\t([^]*)$/);
    return present.has(name) ? ['--cacheinfo', `${mode},${object},${name}`] : [];
  });
  // The same entries without flags, in an index of their own: Git compares them as it does any other file.
  let dir = await fs.mkdtemp(path.join(os.tmpdir(), 'worktree-index-'));
  try {
    let env = { GIT_INDEX_FILE: path.join(dir, 'index') };
    for (let at = 0; at < entries.length; at += ARGS_PER_CALL) {
      await run(['update-index', '--add', ...entries.slice(at, at + ARGS_PER_CALL)], env);
    }
    // Its exit code only repeats what the next command lists.
    await plainGit(['update-index', '-q', '--refresh'], checkout, { timeout: 30_000, env });
    let [changed = null] = await run(['diff-files', '--name-only', '-z', '--ignore-submodules=none'], env);
    return changed;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/**
 * The commits the HEAD of a checkout was on. One made on a detached HEAD belongs to no branch.
 * @param {string} checkout
 * @param {(args: string[]) => ReturnType<typeof plainGit>} [run]
 * @returns {Promise<string[]>}
 */
export async function headCommits(checkout, run = args => plainGit(args, checkout)) {
  let head = await run(['rev-parse', '--verify', 'HEAD']);
  let log = await run(['reflog', 'show', '--format=%H', 'HEAD', '--']);
  if (!head.ok || !log.ok) throw new Error(`cannot read the HEAD of ${checkout}`);
  return [...new Set([head.stdout.trim(), ...log.stdout.split('\n').filter(Boolean)])];
}

/**
 * A commit the HEAD of a worktree was on that no branch, tag or fetched branch has.
 * @param {string} dir the worktree, or its Git admin dir
 * @returns {Promise<string|null>}
 */
export async function unreferencedCommit(dir) {
  let left = await plainGit([
    'rev-list', '--max-count=1', ...await headCommits(dir), '--not', '--branches', '--tags', '--remotes',
  ], dir, { timeout: 30_000, keepShallow: true });
  if (!left.ok) throw new Error(`cannot check the commits made in it: ${left.stderr.trim()}`);
  return left.stdout.trim() || null;
}
