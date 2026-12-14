import fs from 'node:fs/promises';
import path from 'node:path';
import { git, isGitRepo } from '../git-command.js';
import { normalizeChangePath, truncatePatch, MAX_DIFF_LINES, MAX_DIFF_BYTES } from '../git-working-changes.js';

// Read-only Git reads of a review range: the commits between two revisions, the files each commit and the whole
// range touch (renames detected), one file's diff and its texts at both ends, and the commits of a submodule
// whose pointer moved. Local objects only: nothing here fetches, and a missing object is reported, not repaired.

export const WORKTREE = 'worktree';
export const MAX_RANGE_COMMITS = 200;
export const MAX_RANGE_FILES = 1000;
export const MAX_TEXT_BYTES = 1024 * 1024;
const GIT_TIMEOUT = 30_000;
const SUBMODULE_MODE = '160000';
const ZERO_OBJECT = /^0+$/;
const DIFF_FLAGS = [
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '-M',
  '--relative',
];

const STATUS_BY_LETTER = {
  A: 'added',
  C: 'copied',
  D: 'deleted',
  M: 'modified',
  R: 'renamed',
  T: 'typechange',
  U: 'unmerged',
};

/**
 * @typedef {object} RangeChange
 * @property {string} path
 * @property {string|null} oldPath
 * @property {string} status
 * @property {string|null} oldBlob object id at the base, null when the file is new
 * @property {string|null} newBlob object id at the head, null when deleted or not hashed (working tree)
 * @property {boolean} submodule the entry is a submodule pointer
 */

/**
 * @typedef {object} RangeCommit
 * @property {string} sha
 * @property {string} short
 * @property {string} subject
 * @property {string} date ISO committer date
 */

async function run(args, dir, failure) {
  let result = await git(args, dir, { timeout: GIT_TIMEOUT });
  if (!result.ok) throw new Error(result.stderr.trim() || failure);
  return result.stdout;
}

/**
 * A revision as a client may name it: a commit id or a ref name, never an option, a range or a path escape.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeRevision(value) {
  let raw = String(value ?? '').trim();
  if (!raw || raw.startsWith('-') || raw.includes('..') || !/^[\w./@^~-]+$/.test(raw)) {
    throw new Error(`Invalid revision: ${raw}`);
  }
  return raw;
}

/**
 * @param {string} dir
 * @param {unknown} revision
 * @returns {Promise<string>} the full commit id
 */
export async function resolveCommit(dir, revision) {
  let name = normalizeRevision(revision);
  let result = await git([
    'rev-parse',
    '--verify',
    '--quiet',
    `${name}^{commit}`,
  ], dir, { timeout: 5000 });
  let sha = result.stdout.trim();
  if (!result.ok || !sha) throw new Error(`Unknown revision: ${name}`);
  return sha;
}

/**
 * Commits reachable from the head and not from the base, oldest first.
 * @param {string} dir
 * @param {string} base
 * @param {string} head
 * @returns {Promise<{ commits: RangeCommit[], truncated: boolean }>}
 */
export async function listRangeCommits(dir, base, head) {
  let output = await run([
    'log',
    '--reverse',
    '--no-color',
    '--format=%H%x1f%h%x1f%s%x1f%cI',
    `${base}..${head}`,
  ], dir, 'git log failed');
  let commits = output.split('\n').filter(Boolean).map((line) => {
    let [sha, short, subject, date] = line.split('\x1f');
    return {
      sha,
      short,
      subject,
      date,
    };
  });
  return {
    commits: commits.slice(-MAX_RANGE_COMMITS),
    truncated: commits.length > MAX_RANGE_COMMITS,
  };
}

/**
 * Parse `git diff --raw -z --no-abbrev` output.
 * @param {string} output
 * @returns {RangeChange[]}
 */
export function parseRawDiff(output) {
  let tokens = output.split('\0');
  let changes = [];
  let index = 0;
  while (index < tokens.length) {
    let header = tokens[index++];
    if (!header || !header.startsWith(':')) continue;
    let [oldMode, newMode, oldBlob, newBlob, code = 'M'] = header.slice(1).split(' ');
    let letter = code[0];
    let renamed = letter === 'R' || letter === 'C';
    let first = tokens[index++];
    let second = renamed ? tokens[index++] : null;
    changes.push({
      path: renamed ? second : first,
      oldPath: renamed ? first : null,
      status: STATUS_BY_LETTER[letter] || 'modified',
      oldBlob: ZERO_OBJECT.test(oldBlob) ? null : oldBlob,
      newBlob: ZERO_OBJECT.test(newBlob) ? null : newBlob,
      submodule: oldMode === SUBMODULE_MODE || newMode === SUBMODULE_MODE,
    });
  }
  return changes.filter((change) => change.path);
}

/**
 * The files one commit changes against its first parent (the root commit against the empty tree).
 * @param {string} dir
 * @param {string} sha
 * @returns {Promise<RangeChange[]>}
 */
export async function readCommitChanges(dir, sha) {
  let output = await run([
    'diff-tree',
    '-r',
    '--root',
    '--no-commit-id',
    '--raw',
    '-z',
    '--no-abbrev',
    ...DIFF_FLAGS,
    sha,
  ], dir, 'git diff-tree failed');
  return parseRawDiff(output);
}

async function hashWorkingFile(dir, filePath) {
  let result = await git([
    'hash-object',
    '--',
    filePath,
  ], dir, { timeout: GIT_TIMEOUT });
  return result.ok ? result.stdout.trim() || null : null;
}

/**
 * The files the range changes, from the base to the head commit or to the working tree (untracked files included).
 * @param {string} dir
 * @param {string} base
 * @param {string} head a commit id or WORKTREE
 * @returns {Promise<{ changes: RangeChange[], truncated: boolean }>}
 */
export async function readRangeChanges(dir, base, head) {
  let worktree = head === WORKTREE;
  let output = await run([
    'diff',
    '--raw',
    '-z',
    '--no-abbrev',
    ...DIFF_FLAGS,
    base,
    ...(worktree ? [] : [head]),
  ], dir, 'git diff failed');
  let changes = parseRawDiff(output);
  if (worktree) {
    let untracked = await run([
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
    ], dir, 'git ls-files failed');
    for (let filePath of untracked.split('\0').filter(Boolean)) {
      changes.push({
        path: filePath,
        oldPath: null,
        status: 'added',
        oldBlob: null,
        newBlob: null,
        submodule: false,
      });
    }
    for (let change of changes) {
      if (!change.newBlob && change.status !== 'deleted' && !change.submodule) {
        change.newBlob = await hashWorkingFile(dir, change.path);
      }
    }
  }
  return {
    changes: changes.slice(0, MAX_RANGE_FILES),
    truncated: changes.length > MAX_RANGE_FILES,
  };
}

/**
 * Added and deleted line counts per path for the range (binary files report null).
 * @param {string} dir
 * @param {string} base
 * @param {string} head a commit id or WORKTREE
 * @returns {Promise<Map<string, { additions: number|null, deletions: number|null }>>}
 */
export async function readRangeNumstat(dir, base, head) {
  let result = await git([
    'diff',
    '--numstat',
    '-z',
    ...DIFF_FLAGS,
    base,
    ...(head === WORKTREE ? [] : [head]),
  ], dir, { timeout: GIT_TIMEOUT });
  let stats = new Map();
  if (!result.ok) return stats;
  let tokens = result.stdout.split('\0');
  let index = 0;
  while (index < tokens.length) {
    let record = tokens[index++];
    if (!record) continue;
    let [added, deleted, recordPath = ''] = record.split('\t');
    let filePath = recordPath;
    if (!filePath) {
      index++;
      filePath = tokens[index++];
    }
    let binary = added === '-';
    stats.set(filePath, {
      additions: binary ? null : Number(added),
      deletions: binary ? null : Number(deleted),
    });
  }
  return stats;
}

/**
 * The text of a blob, or null when it is binary, larger than the limit or missing.
 * @param {string} dir
 * @param {string|null} blob
 * @returns {Promise<string|null>}
 */
export async function readBlobText(dir, blob) {
  if (!blob || !/^[0-9a-f]{7,64}$/.test(blob)) return null;
  let size = await git([
    'cat-file',
    '-s',
    blob,
  ], dir, { timeout: 5000 });
  if (!size.ok || Number(size.stdout.trim()) > MAX_TEXT_BYTES) return null;
  let content = await git([
    'cat-file',
    'blob',
    blob,
  ], dir, { timeout: GIT_TIMEOUT });
  if (!content.ok || content.stdout.includes('\0')) return null;
  return content.stdout;
}

/**
 * The text of a file in the working tree, or null when it is binary, larger than the limit or missing.
 * @param {string} dir
 * @param {string} filePath
 * @returns {Promise<string|null>}
 */
export async function readWorkingText(dir, filePath) {
  try {
    let stat = await fs.stat(path.join(dir, filePath));
    if (!stat.isFile() || stat.size > MAX_TEXT_BYTES) return null;
    let text = await fs.readFile(path.join(dir, filePath), 'utf8');
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

/**
 * One file's diff over the range or over one commit, cut to the diff limits, with the full texts of both ends when
 * they are small text files (so a viewer can collapse unchanged lines and expand context).
 * @param {string} dir
 * @param {{ base: string, head: string, path: unknown, oldPath?: unknown, oldBlob?: string|null, newBlob?: string|null }} request
 */
export async function readRangeFileDiff(dir, request) {
  let filePath = normalizeChangePath(request.path);
  let oldPath = request.oldPath ? normalizeChangePath(request.oldPath) : null;
  let worktree = request.head === WORKTREE;
  let result = await git([
    'diff',
    ...DIFF_FLAGS,
    request.base,
    ...(worktree ? [] : [request.head]),
    '--',
    filePath,
    ...(oldPath ? [oldPath] : []),
  ], dir, { timeout: GIT_TIMEOUT });
  if (!result.ok) throw new Error(result.stderr.trim() || 'git diff failed');
  let patch = result.stdout;
  let binary = /^Binary files .* differ$/m.test(patch);
  let [originalText, modifiedText] = binary ? [null, null] : await Promise.all([
    request.oldBlob ? readBlobText(dir, request.oldBlob) : Promise.resolve(''),
    worktree && !request.newBlob ? readWorkingText(dir, filePath) : (request.newBlob ? readBlobText(dir, request.newBlob) : Promise.resolve('')),
  ]);
  return {
    path: filePath,
    oldPath,
    binary,
    empty: !patch,
    originalText,
    modifiedText,
    ...truncatePatch(patch, {
      maxLines: MAX_DIFF_LINES,
      maxBytes: MAX_DIFF_BYTES,
    }),
  };
}

/**
 * Changed line blocks between two blobs (`git diff -U0`), as old and new start lines and counts.
 * @param {string} dir
 * @param {string} oldBlob
 * @param {string} newBlob
 * @returns {Promise<Array<{ oldStart: number, oldCount: number, newStart: number, newCount: number }>|null>} null when unreadable
 */
export async function readBlobHunks(dir, oldBlob, newBlob) {
  let result = await git([
    'diff',
    '--no-color',
    '--no-ext-diff',
    '-U0',
    oldBlob,
    newBlob,
  ], dir, { timeout: GIT_TIMEOUT });
  if (!result.ok) return null;
  let hunks = [];
  for (let match of result.stdout.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    hunks.push({
      oldStart: Number(match[1]),
      oldCount: match[2] === undefined ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newCount: match[4] === undefined ? 1 : Number(match[4]),
    });
  }
  return hunks;
}

/**
 * The commits of a submodule whose pointer moved from `from` to `to`, read from the submodule's own checkout.
 * @param {string} dir the parent project folder
 * @param {string} submodulePath relative to the parent
 * @param {string|null} from
 * @param {string|null} to
 * @returns {Promise<{ available: boolean, reason: string, dir: string, commits: RangeCommit[], truncated: boolean }>}
 */
export async function readSubmoduleRange(dir, submodulePath, from, to) {
  let subDir = path.join(dir, normalizeChangePath(submodulePath));
  let empty = {
    dir: subDir,
    commits: [],
    truncated: false,
  };
  if (!from || !to) {
    return {
      ...empty,
      available: false,
      reason: 'pointer_added_or_removed',
    };
  }
  if (!await isGitRepo(subDir)) {
    return {
      ...empty,
      available: false,
      reason: 'not_checked_out',
    };
  }
  for (let sha of [from, to]) {
    let probe = await git([
      'cat-file',
      '-e',
      `${sha}^{commit}`,
    ], subDir, { timeout: 5000 });
    if (!probe.ok) {
      return {
        ...empty,
        available: false,
        reason: 'objects_missing',
      };
    }
  }
  return {
    ...await listRangeCommits(subDir, from, to),
    dir: subDir,
    available: true,
    reason: '',
  };
}
