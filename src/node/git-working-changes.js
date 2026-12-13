import fs from 'node:fs/promises';
import path from 'node:path';
import { git, isGitRepo } from './git-command.js';

// Read-only view of the uncommitted changes in a project's Git working tree: staged changes (index vs HEAD),
// unstaged changes (working tree vs index) and untracked files, all with paths relative to the project
// folder, also when the project is a subfolder of a larger repository (`--relative`).

export const MAX_LISTED_FILES = 1000;
export const MAX_DIFF_LINES = 4000;
export const MAX_DIFF_BYTES = 1024 * 1024;
const MAX_COUNTED_FILE_BYTES = 2 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8000;
const GIT_TIMEOUT = 30_000;
const DIFF_FLAGS = [
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '-M',
  '--relative',
];

export const CHANGE_AREAS = [
  'staged',
  'unstaged',
  'untracked',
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
 * Parse `git diff --name-status -z` output.
 * @param {string} output
 * @returns {Array<{ path: string, oldPath: string|null, status: string }>}
 */
export function parseNameStatus(output) {
  let tokens = output.split('\0');
  let entries = [];
  let index = 0;
  while (index < tokens.length) {
    let code = tokens[index++];
    if (!code) continue;
    let letter = code[0];
    let status = STATUS_BY_LETTER[letter] || 'modified';
    if (letter === 'R' || letter === 'C') {
      let oldPath = tokens[index++];
      let newPath = tokens[index++];
      entries.push({
        path: newPath,
        oldPath,
        status,
      });
    } else {
      entries.push({
        path: tokens[index++],
        oldPath: null,
        status,
      });
    }
  }
  return entries.filter((entry) => entry.path);
}

/**
 * Parse `git diff --numstat -z` output into stats keyed by the new path.
 * Binary files report `-` for both counts.
 * @param {string} output
 * @returns {Map<string, { additions: number|null, deletions: number|null, binary: boolean }>}
 */
export function parseNumstat(output) {
  let tokens = output.split('\0');
  let stats = new Map();
  let index = 0;
  while (index < tokens.length) {
    let record = tokens[index++];
    if (!record) continue;
    let [added, deleted, recordPath = ''] = record.split('\t');
    let filePath = recordPath;
    if (!filePath) {
      // A rename record leaves the path empty and is followed by the old and new paths.
      index++;
      filePath = tokens[index++];
    }
    let binary = added === '-' && deleted === '-';
    stats.set(filePath, {
      additions: binary ? null : Number(added),
      deletions: binary ? null : Number(deleted),
      binary,
    });
  }
  return stats;
}

/**
 * Cut a patch to the line and byte budget at a line boundary.
 * @param {string} patch
 * @param {{ maxLines?: number, maxBytes?: number }} [limits]
 * @returns {{ patch: string, truncated: boolean, totalLines: number, shownLines: number }}
 */
export function truncatePatch(patch, { maxLines = MAX_DIFF_LINES, maxBytes = MAX_DIFF_BYTES } = {}) {
  if (!patch) {
    return {
      patch: '',
      truncated: false,
      totalLines: 0,
      shownLines: 0,
    };
  }
  let lines = patch.endsWith('\n') ? patch.slice(0, -1).split('\n') : patch.split('\n');
  let totalLines = lines.length;
  let shown = [];
  let bytes = 0;
  for (let line of lines) {
    if (shown.length >= maxLines || bytes + line.length + 1 > maxBytes) break;
    shown.push(line);
    bytes += line.length + 1;
  }
  let truncated = shown.length < totalLines;
  return {
    patch: truncated ? `${shown.join('\n')}\n` : patch,
    truncated,
    totalLines,
    shownLines: shown.length,
  };
}

function isBinaryPatch(patch) {
  return /^Binary files .* differ$/m.test(patch) || /^GIT binary patch$/m.test(patch);
}

async function countUntrackedFile(filePath) {
  try {
    let stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size > MAX_COUNTED_FILE_BYTES) {
      return {
        additions: null,
        deletions: 0,
        binary: false,
      };
    }
    let buffer = await fs.readFile(filePath);
    if (buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
      return {
        additions: null,
        deletions: null,
        binary: true,
      };
    }
    let text = buffer.toString('utf8');
    let additions = text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0;
    return {
      additions,
      deletions: 0,
      binary: false,
    };
  } catch {
    return {
      additions: null,
      deletions: 0,
      binary: false,
    };
  }
}

function splitNul(output) {
  return output.split('\0').filter(Boolean);
}

async function readArea(projectDir, cached) {
  let base = [
    'diff',
    ...(cached ? ['--cached'] : []),
    ...DIFF_FLAGS,
    '-z',
  ];
  let [names, numbers] = await Promise.all([
    git([
      ...base,
      '--name-status',
    ], projectDir, { timeout: GIT_TIMEOUT }),
    git([
      ...base,
      '--numstat',
    ], projectDir, { timeout: GIT_TIMEOUT }),
  ]);
  if (!names.ok) throw new Error(names.stderr.trim() || 'git diff failed');
  let stats = parseNumstat(numbers.ok ? numbers.stdout : '');
  let area = cached ? 'staged' : 'unstaged';
  return parseNameStatus(names.stdout).map((entry) => ({
    ...entry,
    area,
    ...(stats.get(entry.path) || {
      additions: null,
      deletions: null,
      binary: false,
    }),
  }));
}

async function listUntracked(projectDir) {
  let result = await git([
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  ], projectDir, { timeout: GIT_TIMEOUT });
  if (!result.ok) throw new Error(result.stderr.trim() || 'git ls-files failed');
  return splitNul(result.stdout);
}

// The repository a project folder belongs to: the name of its top folder, and the project folder inside it ('' at
// the top). Two projects can share a repository; the project id still tells their changes apart.
async function readRepositoryIdentity(projectDir) {
  let result = await git([
    'rev-parse',
    '--show-toplevel',
    '--show-prefix',
  ], projectDir, { timeout: 5000 });
  let [topLevel = '', prefix = ''] = result.ok ? result.stdout.split('\n') : [];
  return {
    repositoryName: topLevel ? path.basename(topLevel) : null,
    repositoryPrefix: prefix.replace(/\/$/, ''),
  };
}

async function readHead(projectDir) {
  let [branch, head] = await Promise.all([
    git([
      'symbolic-ref',
      '--short',
      '-q',
      'HEAD',
    ], projectDir, { timeout: 5000 }),
    git([
      'rev-parse',
      '--short',
      '-q',
      '--verify',
      'HEAD',
    ], projectDir, { timeout: 5000 }),
  ]);
  return {
    branch: branch.ok ? branch.stdout.trim() || null : null,
    head: head.ok ? head.stdout.trim() || null : null,
  };
}

function summarize(files) {
  return files.reduce((totals, file) => ({
    files: totals.files + 1,
    additions: totals.additions + (file.additions || 0),
    deletions: totals.deletions + (file.deletions || 0),
  }), {
    files: 0,
    additions: 0,
    deletions: 0,
  });
}

/**
 * List the uncommitted changes of a project folder.
 * @param {string} projectDir
 * @param {{ maxFiles?: number }} [options]
 */
export async function listWorkingChanges(projectDir, { maxFiles = MAX_LISTED_FILES } = {}) {
  if (!await isGitRepo(projectDir)) {
    return {
      repository: false,
      staged: [],
      unstaged: [],
      totals: summarize([]),
      truncated: false,
    };
  }
  let [staged, unstaged, untrackedPaths, head, identity] = await Promise.all([
    readArea(projectDir, true),
    readArea(projectDir, false),
    listUntracked(projectDir),
    readHead(projectDir),
    readRepositoryIdentity(projectDir),
  ]);
  let budget = Math.max(0, maxFiles - staged.length - unstaged.length);
  let untracked = await Promise.all(untrackedPaths.slice(0, budget).map(async (filePath) => ({
    path: filePath,
    oldPath: null,
    status: 'untracked',
    area: 'untracked',
    ...await countUntrackedFile(path.join(projectDir, filePath)),
  })));
  let truncated = staged.length + unstaged.length + untrackedPaths.length > maxFiles;
  let stagedShown = staged.slice(0, maxFiles);
  let unstagedShown = [
    ...unstaged,
    ...untracked,
  ].slice(0, Math.max(0, maxFiles - stagedShown.length));
  return {
    repository: true,
    ...identity,
    ...head,
    staged: stagedShown,
    unstaged: unstagedShown,
    totals: summarize([
      ...stagedShown,
      ...unstagedShown,
    ]),
    truncated,
  };
}

/**
 * Reject paths that are absolute or leave the project folder.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeChangePath(value) {
  let raw = String(value ?? '').trim();
  if (!raw) throw new Error('Missing path');
  if (path.isAbsolute(raw) || raw.includes('\0')) throw new Error(`Invalid path: ${raw}`);
  let normalized = path.posix.normalize(raw.split(path.sep).join('/'));
  if (normalized === '..' || normalized.startsWith('../') || normalized === '.') {
    throw new Error(`Invalid path: ${raw}`);
  }
  return normalized;
}

async function readUntrackedPatch(projectDir, filePath) {
  let listed = await git([
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
    '--',
    filePath,
  ], projectDir, { timeout: GIT_TIMEOUT });
  if (!listed.ok || !splitNul(listed.stdout).includes(filePath)) {
    throw new Error(`Not an untracked file: ${filePath}`);
  }
  // --no-index exits with 1 when the inputs differ, which is the expected case here.
  let result = await git([
    'diff',
    '--no-index',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--',
    '/dev/null',
    filePath,
  ], projectDir, { timeout: GIT_TIMEOUT });
  if (!result.ok && result.code !== 1) throw new Error(result.stderr.trim() || 'git diff failed');
  return result.stdout;
}

async function readTrackedPatch(projectDir, filePath, oldPath, cached) {
  let result = await git([
    'diff',
    ...(cached ? ['--cached'] : []),
    ...DIFF_FLAGS,
    '--',
    filePath,
    ...(oldPath ? [oldPath] : []),
  ], projectDir, { timeout: GIT_TIMEOUT });
  if (!result.ok) throw new Error(result.stderr.trim() || 'git diff failed');
  return result.stdout;
}

/**
 * Read the unified diff of one changed file.
 * @param {string} projectDir
 * @param {{ path: unknown, area?: unknown, oldPath?: unknown, maxLines?: unknown }} request
 */
export async function readWorkingChangeDiff(projectDir, request) {
  let filePath = normalizeChangePath(request.path);
  let oldPath = request.oldPath ? normalizeChangePath(request.oldPath) : null;
  let area = String(request.area || 'unstaged');
  if (!CHANGE_AREAS.includes(area)) throw new Error(`Invalid area: ${area}`);
  if (!await isGitRepo(projectDir)) throw new Error('Not a Git repository');
  let patch = area === 'untracked'
    ? await readUntrackedPatch(projectDir, filePath)
    : await readTrackedPatch(projectDir, filePath, oldPath, area === 'staged');
  let binary = isBinaryPatch(patch);
  let limited = truncatePatch(patch, {
    maxLines: Math.min(Number(request.maxLines) || MAX_DIFF_LINES, MAX_DIFF_LINES),
    maxBytes: MAX_DIFF_BYTES,
  });
  return {
    path: filePath,
    oldPath,
    area,
    binary,
    empty: !patch,
    ...limited,
  };
}

/**
 * Resolve the folder of a portal project: a registered project's path, or the portal project root when no
 * projectId is given. Clients pass project IDs, never folder paths.
 * @param {unknown} projectId
 * @param {{ stateGraph: { getProjectHistory: () => Array<{ id: string, path?: string }> }, projectRoot: string }} context
 * @returns {string}
 */
export function resolveProjectDir(projectId, { stateGraph, projectRoot }) {
  if (!projectId) return projectRoot;
  let project = stateGraph.getProjectHistory().find((item) => item.id === projectId);
  if (!project?.path) throw new Error(`Unknown project: ${projectId}`);
  return project.path;
}
