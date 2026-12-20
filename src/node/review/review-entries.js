import path from 'node:path';
import { git } from '../git-command.js';
import {
  WORKTREE,
  listRangeCommits,
  readCommitChanges,
  readRangeChanges,
  readRangeNumstat,
  readSubmoduleRange,
  resolveCommit,
} from './git-review-range.js';
import { countHidden, hiddenCategories, readGeneratedPaths } from './review-classify.js';
import { ROOT_ENTRY, WORKTREE_ENTRY, viewedKey } from './review-store.js';

// The repositories of a review set ("entries") and their file lists: the project range, a nested range for each
// submodule pointer the range moves (two levels at most), and the uncommitted changes of the checkout as a separate
// entry with unknown provenance. File lists are the union of the files the included commits touch (section 7).

const MAX_NESTING = 2;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const COMMIT_CACHE_LIMIT = 2000;

// A commit's changed files never change, so they are read once per checkout.
let commitChangesCache = new Map();

/**
 * @param {string} dir
 * @param {string} sha
 */
async function commitChanges(dir, sha) {
  let key = `${dir}\0${sha}`;
  if (!commitChangesCache.has(key)) {
    if (commitChangesCache.size >= COMMIT_CACHE_LIMIT) commitChangesCache.delete(commitChangesCache.keys().next().value);
    commitChangesCache.set(key, await readCommitChanges(dir, sha));
  }
  return commitChangesCache.get(key);
}

/**
 * @param {string} projectDir
 * @param {{ path: string }} entry
 * @returns {string}
 */
export function entryDir(projectDir, entry) {
  return entry.path ? path.join(projectDir, entry.path) : projectDir;
}

/**
 * @param {Array<object>} commits
 * @param {Array<{ sha: string, included: boolean, reason: string }>} previous
 */
function withInclusion(commits, previous = []) {
  let known = new Map(previous.map((commit) => [commit.sha, commit]));
  return commits.map((commit) => ({
    ...commit,
    included: known.get(commit.sha)?.included ?? true,
    reason: known.get(commit.sha)?.reason ?? '',
  }));
}

/**
 * @param {string} projectDir
 * @param {object} parent
 * @param {number} depth
 * @param {Map<string, object>} previous entries by id, whose commit inclusion is kept
 * @returns {Promise<Array<object>>}
 */
async function nestedEntries(projectDir, parent, depth, previous) {
  if (depth > MAX_NESTING) return [];
  let parentDir = entryDir(projectDir, parent);
  let { changes } = await readRangeChanges(parentDir, parent.base, parent.head);
  let nested = [];
  for (let change of changes.filter((item) => item.submodule)) {
    let relative = parent.path ? `${parent.path}/${change.path}` : change.path;
    let id = `sub:${relative}`;
    let range = await readSubmoduleRange(parentDir, change.path, change.oldBlob, change.newBlob);
    let entry = {
      id,
      kind: 'submodule',
      label: relative,
      path: relative,
      parent: parent.id,
      base: change.oldBlob,
      head: change.newBlob,
      available: range.available,
      reason: range.reason,
      commits: withInclusion(range.commits, previous.get(id)?.commits),
      truncated: range.truncated,
    };
    nested.push(entry);
    if (range.available) nested.push(...await nestedEntries(projectDir, entry, depth + 1, previous));
  }
  return nested;
}

/**
 * The entries of a range of the project: the project itself and its moved submodules.
 * @param {string} projectDir
 * @param {{ base: string, head: string, previous?: Array<object> }} range revisions as named by a card or a person
 * @returns {Promise<Array<object>>}
 */
export async function buildEntries(projectDir, { base, head, previous = [] }) {
  let baseSha = await resolveCommit(projectDir, base);
  let headSha = await resolveCommit(projectDir, head);
  let known = new Map(previous.map((entry) => [entry.id, entry]));
  let { commits, truncated } = await listRangeCommits(projectDir, baseSha, headSha);
  let root = {
    id: ROOT_ENTRY,
    kind: 'repository',
    label: path.basename(projectDir),
    path: '',
    parent: null,
    base: baseSha,
    head: headSha,
    commits: withInclusion(commits, known.get(ROOT_ENTRY)?.commits),
    truncated,
  };
  return [
    root,
    ...await nestedEntries(projectDir, root, 1, known),
  ];
}

/**
 * The uncommitted changes of the project checkout against its own HEAD, or null when it is clean.
 * @param {string} projectDir
 * @param {string} label
 * @returns {Promise<object|null>}
 */
export async function readWorktreeEntry(projectDir, label) {
  let checkoutHead;
  try {
    checkoutHead = await resolveCommit(projectDir, 'HEAD');
  } catch {
    return null;
  }
  let { changes } = await readRangeChanges(projectDir, checkoutHead, WORKTREE);
  if (!changes.length) return null;
  return {
    id: WORKTREE_ENTRY,
    kind: 'worktree',
    label,
    path: '',
    parent: null,
    base: checkoutHead,
    head: WORKTREE,
    commits: [],
    truncated: false,
  };
}

/**
 * The id that changes whenever a file's content at the head changes (a deletion keeps its base blob).
 * @param {{ newBlob: string|null, oldBlob: string|null }} file
 * @returns {string}
 */
export function contentId(file) {
  return file.newBlob || `deleted:${file.oldBlob || ''}`;
}

/**
 * @param {string} dir
 * @param {Array<object>} commits
 */
async function attribution(dir, commits) {
  let touchedBy = new Map();
  let excludedBy = new Map();
  let includedPaths = new Set();
  for (let commit of commits) {
    for (let change of await commitChanges(dir, commit.sha)) {
      let paths = [change.path, change.oldPath].filter(Boolean);
      let target = commit.included ? touchedBy : excludedBy;
      for (let filePath of paths) {
        if (!target.has(filePath)) target.set(filePath, []);
        target.get(filePath).push({
          sha: commit.sha,
          short: commit.short,
        });
        if (commit.included) includedPaths.add(filePath);
      }
    }
  }
  return {
    touchedBy,
    excludedBy,
    includedPaths,
  };
}

/**
 * The paths a range changed between an earlier head and the current one, or null when there is no earlier head.
 * @param {string} dir
 * @param {string|null} since
 * @param {string} head
 * @returns {Promise<Set<string>|null>}
 */
async function changedSince(dir, since, head) {
  if (!since) return null;
  if (since === head) return new Set();
  try {
    let { changes } = await readRangeChanges(dir, since, head);
    return new Set(changes.flatMap((change) => [change.path, change.oldPath].filter(Boolean)));
  } catch {
    return null;
  }
}

/**
 * The file list of one entry with attribution, hidden categories, Viewed state, changes since the previous round
 * and comment counts.
 * @param {string} projectDir
 * @param {object} entry
 * @param {object} context
 * @param {Record<string, { blob: string }>} context.viewed
 * @param {Array<object>} context.comments
 * @param {string|null} context.since the head this entry had when the previous round was submitted
 * @param {Record<string, string[]>} [context.patterns] per-project hidden patterns
 */
export async function listEntryFiles(projectDir, entry, { viewed, comments, since, patterns }) {
  if (entry.available === false) {
    return {
      files: [],
      hidden: countHidden([]),
      truncated: false,
    };
  }
  let dir = entryDir(projectDir, entry);
  let [range, numstat] = await Promise.all([
    readRangeChanges(dir, entry.base, entry.head),
    readRangeNumstat(dir, entry.base, entry.head),
  ]);
  let scoped = entry.commits.length ? await attribution(dir, entry.commits) : null;
  let inScope = range.changes.filter((change) => !scoped
    || scoped.includedPaths.has(change.path)
    || (change.oldPath && scoped.includedPaths.has(change.oldPath)));
  let generated = await readGeneratedPaths(dir, inScope.map((change) => change.path));
  let hidden = hiddenCategories(inScope, generated, { patterns });
  let sinceChanged = await changedSince(dir, since, entry.head);
  let files = inScope.map((change) => {
    let mark = viewed[viewedKey(entry.id, change.path)];
    let currentId = contentId(change);
    let fileComments = comments.filter((comment) => comment.entryId === entry.id && comment.path === change.path);
    let stats = numstat.get(change.path) ?? {
      additions: null,
      deletions: null,
    };
    return {
      ...change,
      ...stats,
      contentId: currentId,
      touchedBy: scoped?.touchedBy.get(change.path) ?? scoped?.touchedBy.get(change.oldPath) ?? [],
      excludedBy: scoped?.excludedBy.get(change.path) ?? scoped?.excludedBy.get(change.oldPath) ?? [],
      hidden: hidden.get(change.path) ?? null,
      viewed: Boolean(mark && mark.blob === currentId),
      viewedStale: Boolean(mark && mark.blob !== currentId),
      sinceLastReview: sinceChanged ? sinceChanged.has(change.path) || Boolean(change.oldPath && sinceChanged.has(change.oldPath)) : null,
      comments: {
        open: fileComments.filter((comment) => comment.state === 'open').length,
        total: fileComments.length,
      },
    };
  });
  return {
    files,
    hidden: countHidden(hidden.values()),
    truncated: range.truncated,
  };
}

/**
 * The parent revision of a commit, or the empty tree for a root commit.
 * @param {string} dir
 * @param {string} sha
 * @returns {Promise<string>}
 */
export async function commitParent(dir, sha) {
  let result = await git([
    'rev-parse',
    '--verify',
    '--quiet',
    `${sha}^`,
  ], dir, { timeout: 5000 });
  return result.ok && result.stdout.trim() ? result.stdout.trim() : EMPTY_TREE;
}

/**
 * One file as a single commit changed it (the per-commit view of a file mixed between commits).
 * @param {string} dir
 * @param {string} sha
 * @param {string} filePath
 */
export async function commitFileChange(dir, sha, filePath) {
  let changes = await commitChanges(dir, sha);
  return changes.find((change) => change.path === filePath || change.oldPath === filePath) ?? null;
}
