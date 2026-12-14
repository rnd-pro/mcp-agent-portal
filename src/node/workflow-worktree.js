import fs from 'node:fs/promises';
import path from 'node:path';
import { git } from './git-command.js';
import { PROJECT_GRAPH_CACHE_FILE } from './project-graph/technical-context.js';

export { isGitRepo } from './git-command.js';

// Per-card git worktree isolation for the autonomous workflow board. Each file-mutating card runs in
// its own git worktree on a dedicated branch cut from the base ref, so concurrent cards never share an
// uncommitted working tree. The board commits the worktree to its branch, merges it back into the base,
// and removes the worktree — all autonomously in autonomous mode. Commits and merges run as the
// configured git identity (never an identity of the board's own), stage explicit paths, and pass every
// installed git hook. Card branches are never deleted and nothing is ever pushed: publication beyond
// the local base branch belongs to a human or the orchestrator that supervises the board. With isolation in force, the
// file-scope blocker only has to reserve files for a RUNNING run; a finished-but-uncommitted card holds
// its changes in its OWN tree, invisible to peers, so independent cards run fully in parallel and any
// real overlap surfaces (serialized) at merge time as a conflict the board escalates to a human.
//
// All operations are async (execFile, never execFileSync) so a slow checkout/merge on a large repo
// never freezes the reconcile loop or the single-writer ownership heartbeat. Every helper resolves to a
// structured result instead of throwing, so a transient git failure degrades a single card rather than
// crashing a reconcile pass.

const DEFAULT_BRANCH_PREFIX = 'agent-portal';
const COMMIT_SUBJECT_MAX = 72;
const CONVENTIONAL_SUBJECT = /^[a-z]+(\([^)]+\))?!?: \S/;

// Reduce a card id (already `card-<hex>` in practice) to a path/branch-safe token. Defensive only.
function sanitizeToken(value) {
  return String(value ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[-.]+/, '') || 'card';
}

// git reports worktree paths as canonical realpaths (e.g. macOS resolves /var → /private/var). Resolve
// our computed paths the same way before comparing, so reuse-detection and the orphan-reaper containment
// check work even when the repo lives under a symlinked path. Falls back to a plain resolve when the
// path does not exist yet (nothing to match against in that case).
async function realpathOrResolve(p) {
  try {
    return await fs.realpath(p);
  } catch {
    return path.resolve(p);
  }
}

// The base ref a card branch is cut from: the repo's current branch, or its HEAD sha when detached.
export async function resolveBaseRef(repoRoot) {
  let branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { timeout: 5000 });
  let name = branch.ok ? branch.stdout.trim() : '';
  if (name && name !== 'HEAD') return name;
  let sha = await git(['rev-parse', 'HEAD'], repoRoot, { timeout: 5000 });
  return sha.ok ? sha.stdout.trim() : null;
}

function worktreePathFor(worktreeRoot, cardId) {
  return path.join(worktreeRoot, sanitizeToken(cardId));
}

function branchFor(branchPrefix, cardId) {
  return `${branchPrefix}/${sanitizeToken(cardId)}`;
}

async function branchExists(repoRoot, branch) {
  let ref = await git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot, { timeout: 5000 });
  return ref.ok;
}

async function refreshReusableWorktree({ repoRoot, worktreePath, branch, baseRef, baseSha }) {
  if (!baseRef || !baseSha) return false;
  let currentBranch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath, { timeout: 5000 });
  if (!currentBranch.ok || currentBranch.stdout.trim() !== branch) return false;
  let head = await git(['rev-parse', 'HEAD'], worktreePath, { timeout: 5000 });
  if (head.ok && head.stdout.trim() === baseSha) return false;

  await excludeLocalArtifacts(worktreePath);
  let status = await git(['status', '--porcelain'], worktreePath, { timeout: 10_000 });
  if (!status.ok || status.stdout.trim()) return false;

  let relation = await git(['rev-list', '--left-right', '--count', `${baseRef}...HEAD`], worktreePath, { timeout: 10_000 });
  if (!relation.ok) return false;
  let [, aheadRaw] = relation.stdout.trim().split(/\s+/);
  let ahead = Number(aheadRaw);
  if (!Number.isFinite(ahead) || ahead > 0) return false;

  let reset = await git(['reset', '--hard', baseRef], worktreePath, { timeout: 30_000 });
  return reset.ok;
}

// Parse `git worktree list --porcelain` into [{ path, branch, head }].
export async function listWorktrees(repoRoot) {
  let res = await git(['worktree', 'list', '--porcelain'], repoRoot, { timeout: 10_000 });
  if (!res.ok) return [];
  let entries = [];
  let current = null;
  for (let line of res.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: line.slice('worktree '.length).trim(), branch: null, head: null };
    } else if (line.startsWith('HEAD ') && current) {
      current.head = line.slice('HEAD '.length).trim();
    } else if (line.startsWith('branch ') && current) {
      current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    }
  }
  if (current) entries.push(current);
  return entries;
}

// node_modules is gitignored, so a fresh worktree checks out the source but not its installed deps —
// `npm run test:unit` and any tooling the worker runs would fail. Symlink the base repo's node_modules
// into the worktree so the release gate and the agent see the same installed dependency tree. The link
// is gitignored, so it never appears in the card's changeset. Best-effort: a missing base node_modules
// or a platform without symlink support is not fatal (a card that needs deps will surface a test failure
// through the normal gate, not a silent pass).
async function linkNodeModules(repoRoot, worktreePath) {
  let source = path.join(repoRoot, 'node_modules');
  let target = path.join(worktreePath, 'node_modules');
  try {
    await fs.access(source);
  } catch {
    return false;
  }
  try {
    let workspaceLinks = await findWorkspaceLinks(repoRoot, source);
    let existing = await fs.lstat(target).catch(() => null);
    if (!workspaceLinks.size) {
      if (!existing) await fs.symlink(source, target, 'dir');
    } else {
      if (existing?.isSymbolicLink()) await fs.unlink(target);
      await fs.mkdir(target, { recursive: true });
      for (let entry of await fs.readdir(source)) {
        let link = path.join(target, entry);
        if (await fs.lstat(link).catch(() => null)) continue;
        await fs.symlink(workspaceLinks.get(entry) ?? path.join(source, entry), link);
      }
    }
    // The repo's `.gitignore` matches `node_modules/` (a directory) but the worktree's node_modules is a
    // SYMLINK (a file), which that pattern does NOT match — so without help `git add -A` would stage the
    // symlink and `git status` would count it as a change. Exclude it per-worktree so it is invisible to
    // both the commit and the clean-diff probe.
    await excludeInWorktree(worktreePath, 'node_modules');
    return true;
  } catch {
    return false;
  }
}

// Workspace packages are installed as relative links from node_modules into the repo (for example
// `symbiote-ui -> ../packages/symbiote-ui`). Reached through a symlinked node_modules they resolve to the
// BASE checkout, so the card's tools and tests would read the base sources and report their paths outside
// the card (`../../packages/...`) — which the type gate counts as the project's own errors. Returns the
// entry name -> relative link target of those links, so the card can repoint them at its own checkout.
async function findWorkspaceLinks(repoRoot, nodeModulesPath) {
  let links = new Map();
  for (let entry of await fs.readdir(nodeModulesPath, { withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue;
    let linkTarget = await fs.readlink(path.join(nodeModulesPath, entry.name));
    if (path.isAbsolute(linkTarget)) continue;
    let resolved = path.resolve(nodeModulesPath, linkTarget);
    let insideRepo = !path.relative(repoRoot, resolved).startsWith('..');
    let insideModules = !path.relative(nodeModulesPath, resolved).startsWith('..');
    if (insideRepo && !insideModules) links.set(entry.name, linkTarget);
  }
  return links;
}

// A fresh worktree checks out gitlinks as empty directories: without their submodules a card whose
// tests import a submodule path fails ERR_MODULE_NOT_FOUND, pushing workers into copy-in workarounds
// that then leak into the auto-commit. Each submodule is cloned from the base checkout's own submodule
// (no network), not from the recorded URL: that URL can be a local path to another checkout whose HEAD
// is not the pinned revision, so the pinned commit would be missing, `update` would fail and the card
// would silently keep the clone-time HEAD, a different source than the project worktree runs against.
// Best-effort like linkNodeModules: a repo without submodules is a fast no-op.
async function initSubmodules(repoRoot, worktreePath) {
  let hasModules = await fs.access(path.join(worktreePath, '.gitmodules')).then(() => true, () => false);
  if (!hasModules) return false;
  let listed = await git(
    ['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'],
    worktreePath, { timeout: 5000 },
  );
  let urlOverrides = [];
  for (let line of listed.ok ? listed.stdout.split('\n') : []) {
    let match = line.match(/^submodule\.(.+)\.path (.+)$/);
    if (!match) continue;
    let baseSubmodule = path.join(repoRoot, match[2]);
    let isCheckedOut = await fs.access(path.join(baseSubmodule, '.git')).then(() => true, () => false);
    if (isCheckedOut) urlOverrides.push('-c', `submodule.${match[1]}.url=${baseSubmodule}`);
  }
  let res = await git(
    [
      '-c', 'protocol.file.allow=always', '-c', 'uploadpack.allowAnySHA1InWant=true',
      ...urlOverrides, 'submodule', 'update', '--init', '--recursive',
    ],
    worktreePath, { timeout: 300_000 },
  );
  return res.ok;
}

// Local files of a worker that are never part of a card commit: the node_modules link and the cache file
// project-graph-mcp writes into every directory it scans.
async function excludeLocalArtifacts(worktreePath) {
  await excludeInWorktree(worktreePath, 'node_modules');
  await excludeInWorktree(worktreePath, PROJECT_GRAPH_CACHE_FILE);
}

// Append an entry to a worktree's local git exclude file (idempotent, best-effort).
async function excludeInWorktree(worktreePath, entry) {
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
    // best-effort; commitWorktree also excludes node_modules defensively
  }
}

// The card worktree root stays out of the base repo's `git status` even when the repo does not ignore it:
// a root inside the repo is listed in the repo's local exclude file (shared by all its worktrees).
async function excludeWorktreeRoot(repoRoot, worktreeRoot) {
  let relative = path.relative(await realpathOrResolve(repoRoot), await realpathOrResolve(worktreeRoot));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return;
  await excludeInWorktree(repoRoot, `/${relative.split(path.sep).join('/')}/`);
}

const OWNER_MARKER = 'agent-portal-owner';

// The worktree's own git admin dir (`<repo>/.git/worktrees/<name>`): never part of any checkout, so an
// owner marker there cannot be committed or seen by the card's run.
async function worktreeAdminDir(worktreePath) {
  let res = await git(['rev-parse', '--absolute-git-dir'], worktreePath, { timeout: 5000 });
  return res.ok ? res.stdout.trim() || null : null;
}

async function markWorktreeOwner(worktreePath, owner) {
  let adminDir = await worktreeAdminDir(worktreePath);
  if (!adminDir) return;
  await fs.writeFile(path.join(adminDir, OWNER_MARKER), `${owner}\n`).catch(() => {});
}

// The installation that provisioned a worktree, or null for a worktree without a marker (one made before
// markers existed, or by hand).
export async function readWorktreeOwner(worktreePath) {
  let adminDir = await worktreeAdminDir(worktreePath);
  if (!adminDir) return null;
  let owner = await fs.readFile(path.join(adminDir, OWNER_MARKER), 'utf-8').catch(() => '');
  return owner.trim() || null;
}

// Provision (or reuse) a worktree + branch for a card. Idempotent: a second call for the same card
// returns the existing worktree. `owner` marks the worktree as this installation's, so a reaper of another
// installation sharing the repo leaves it alone. Returns { ok, path, branch, baseRef, baseSha, reused } or
// { ok:false, error }.
export async function provisionWorktree({
  repoRoot, worktreeRoot, cardId, branchPrefix = DEFAULT_BRANCH_PREFIX, owner = null,
}) {
  if (!repoRoot || !worktreeRoot || !cardId) {
    return { ok: false, error: 'provisionWorktree requires repoRoot, worktreeRoot and cardId' };
  }
  let worktreePath = worktreePathFor(worktreeRoot, cardId);
  let branch = branchFor(branchPrefix, cardId);

  // Reuse an already-registered worktree (by branch — unique per card — or by realpath) so a re-run /
  // restart attaches to the card's existing tree instead of failing on a duplicate add.
  let registered = await listWorktrees(repoRoot);
  let wantPath = await realpathOrResolve(worktreePath);
  let existing = null;
  for (let wt of registered) {
    if (wt.branch === branch || (await realpathOrResolve(wt.path)) === wantPath) { existing = wt; break; }
  }
  if (existing) {
    let onDisk = await fs.stat(existing.path).catch(() => null);
    if (onDisk?.isDirectory()) {
      let baseRef = await resolveBaseRef(repoRoot);
      let baseSha = (await git(['rev-parse', 'HEAD'], repoRoot, { timeout: 5000 })).stdout.trim() || null;
      await linkNodeModules(repoRoot, existing.path);
      await refreshReusableWorktree({ repoRoot, worktreePath: existing.path, branch, baseRef, baseSha });
      await linkNodeModules(repoRoot, existing.path);
      await initSubmodules(repoRoot, existing.path);
      await excludeWorktreeRoot(repoRoot, worktreeRoot);
      if (owner) await markWorktreeOwner(existing.path, owner);
      return { ok: true, path: await realpathOrResolve(existing.path), branch, baseRef, baseSha, reused: true };
    }
    // Registered but the directory is gone — prune the stale admin record before recreating.
    await git(['worktree', 'prune'], repoRoot, { timeout: 10_000 });
  }

  let baseRef = await resolveBaseRef(repoRoot);
  if (!baseRef) return { ok: false, error: 'cannot resolve base ref (no commits / not a git repo)' };
  let baseSha = (await git(['rev-parse', 'HEAD'], repoRoot, { timeout: 5000 })).stdout.trim() || null;

  try {
    await fs.mkdir(worktreeRoot, { recursive: true });
  } catch (err) {
    return { ok: false, error: `cannot create worktree root: ${err.message}` };
  }

  let add = (await branchExists(repoRoot, branch))
    ? await git(['worktree', 'add', worktreePath, branch], repoRoot)
    : await git(['worktree', 'add', '-b', branch, worktreePath, baseRef], repoRoot);
  if (!add.ok) {
    return { ok: false, error: `git worktree add failed: ${(add.stderr || add.stdout || '').trim()}` };
  }
  await excludeWorktreeRoot(repoRoot, worktreeRoot);
  if (owner) await markWorktreeOwner(worktreePath, owner);
  await linkNodeModules(repoRoot, worktreePath);
  await initSubmodules(repoRoot, worktreePath);
  return { ok: true, path: await realpathOrResolve(worktreePath), branch, baseRef, baseSha, reused: false };
}

// The paths `git status` reports as changed in a worktree (untracked files listed one by one), so
// the commit stages explicit paths instead of `git add -A`. Ignored and excluded paths (the
// node_modules link) are not reported. A rename or copy staged by the worker lists both paths.
async function changedPaths(worktreePath) {
  let status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], worktreePath, { timeout: 10_000 });
  if (!status.ok) return { ok: false, paths: [], detail: (status.stderr || '').trim() };
  let entries = status.stdout.split('\0');
  let paths = [];
  for (let index = 0; index < entries.length; index += 1) {
    let entry = entries[index];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if ('RC'.includes(entry[0])) {
      index += 1;
      if (entries[index]) paths.push(entries[index]);
    }
  }
  return { ok: true, paths: [...new Set(paths)] };
}

/**
 * Conventional Commits message for a card's commit or merge. A title that already is a conventional
 * subject is kept; any other title becomes `chore: <title>`. The body names the card. No attribution.
 * @param {{ title?: string|null, cardId: string, merge?: { branch: string, baseRef?: string|null } }} input
 * @returns {string}
 */
export function cardCommitMessage({ title, cardId, merge }) {
  let text = String(title ?? '').replace(/\s+/g, ' ').trim() || `card ${cardId}`;
  let trailers = [
    `Card: ${cardId}`,
  ];
  let subject = CONVENTIONAL_SUBJECT.test(text) ? text : `chore: ${text}`;
  if (merge) {
    subject = `chore: merge ${merge.branch}`;
    let into = merge.baseRef ? ` into ${merge.baseRef}` : '';
    // A long base ref moves to the body so the subject never cuts a branch name in half.
    if ((subject + into).length <= COMMIT_SUBJECT_MAX) subject += into;
    else if (merge.baseRef) trailers.unshift(`Base: ${merge.baseRef}`);
  }
  if (subject.length > COMMIT_SUBJECT_MAX) subject = `${subject.slice(0, COMMIT_SUBJECT_MAX - 3).trimEnd()}...`;
  let body = merge ? `${text}\n\n${trailers.join('\n')}` : trailers.join('\n');
  return `${subject}\n\n${body}\n`;
}

// Stage the worktree's changed paths explicitly and commit them onto its branch as the configured git
// identity, with every hook. "Nothing to commit" is a benign no-op (the work was already committed).
// A refused commit (no configured identity, a hook) resolves { ok:false } so the board parks the card.
// Returns { ok, committed, sha, paths, reason }.
export async function commitWorktree({ worktreePath, message }) {
  if (!worktreePath) return { ok: false, committed: false, reason: 'no worktree path' };
  // Idempotent on a removed worktree: if a prior pass already committed + merged + removed the tree and
  // then crashed before the card was marked done, the re-entry finds no directory — treat it as "already
  // committed" so merge (already-up-to-date) and close can still complete instead of wedging the card.
  try {
    await fs.access(worktreePath);
  } catch {
    return { ok: true, committed: false, reason: 'worktree already removed' };
  }
  // The node_modules symlink is not matched by a directory-only `.gitignore` pattern, so it is listed
  // in the worktree's exclude file and never reported as a change; so is a Project Graph cache file.
  await excludeLocalArtifacts(worktreePath);
  let changed = await changedPaths(worktreePath);
  if (!changed.ok) return { ok: false, committed: false, reason: `git status failed: ${changed.detail}` };
  if (!changed.paths.length) {
    let head = await git(['rev-parse', 'HEAD'], worktreePath, { timeout: 5000 });
    return { ok: true, committed: false, sha: head.stdout.trim() || null, paths: [], reason: 'nothing to commit' };
  }
  let add = await git(['add', '--', ...changed.paths], worktreePath);
  if (!add.ok) return { ok: false, committed: false, reason: `git add failed: ${(add.stderr || '').trim()}` };
  let commit = await git(['commit', '-m', message || 'chore: card commit'], worktreePath);
  if (!commit.ok) {
    return { ok: false, committed: false, reason: `git commit failed: ${(commit.stderr || commit.stdout || '').trim()}` };
  }
  let head = await git(['rev-parse', 'HEAD'], worktreePath, { timeout: 5000 });
  return { ok: true, committed: true, sha: head.stdout.trim() || null, paths: changed.paths };
}

// Count commits on the card branch ahead of the base ref — whether there is anything to merge.
// A failed count is NOT "nothing to merge": conflating them would let the publish tail close a card
// whose branch still holds unmerged commits. Resolves { ok:true, count } or { ok:false, detail }.
export async function branchAheadOfBase({ repoRoot, branch, baseRef }) {
  if (!baseRef) return { ok: false, count: null, detail: 'no base ref to count against' };
  let res = await git(['rev-list', '--count', `${baseRef}..${branch}`], repoRoot, { timeout: 10_000 });
  if (!res.ok) {
    return { ok: false, count: null, detail: `git rev-list ${baseRef}..${branch} failed: ${(res.stderr || res.stdout || '').trim() || 'unknown error'}` };
  }
  return { ok: true, count: Number(res.stdout.trim()) || 0 };
}

// The merge commit on the base ref that brought the branch tip in, or null when there is none (the
// branch never had commits of its own).
async function existingMergeCommit({ repoRoot, branch, baseRef }) {
  let tip = await git(['rev-parse', branch], repoRoot, { timeout: 5000 });
  if (!tip.ok) return null;
  let tipSha = tip.stdout.trim();
  let merges = await git(['log', '--merges', '--format=%H %P', `${tipSha}..${baseRef}`], repoRoot, { timeout: 10_000 });
  if (!merges.ok) return null;
  let found = merges.stdout.split('\n')
    .map(line => line.trim().split(' '))
    .reverse()
    .find(([, ...parents]) => parents.slice(1).includes(tipSha));
  return found?.[0] ?? null;
}

// Merge the card branch into the base ref in the main repo. A clean merge resolves
// { ok:true, merged, sha } (sha: the merge commit). A conflict aborts the merge (restoring the base
// tree) and resolves { ok:false, conflict:true, detail } so the caller can escalate to a human with the
// worktree intact.
// Any failure to even COUNT what needs merging (renamed/deleted base ref, rev-list timeout) also
// resolves { ok:false } — never "nothing to merge" — so the caller parks the card with the branch
// intact instead of publishing a false success and deleting committed work.
// The merge commit is made by the configured git identity and passes the merge hooks.
export async function mergeWorktree({ repoRoot, branch, baseRef, message }) {
  if (!repoRoot || !branch) return { ok: false, conflict: false, detail: 'merge requires repoRoot and branch' };
  // Crash-retry, or a branch a human removed after the merge: a missing branch is the ONLY case where
  // "nothing to merge" may be inferred from an unanswerable ahead-count.
  if (!(await branchExists(repoRoot, branch))) {
    return { ok: true, merged: false, detail: 'card branch no longer exists (already merged and removed)' };
  }
  let ahead = await branchAheadOfBase({ repoRoot, branch, baseRef });
  if (!ahead.ok) return { ok: false, conflict: false, detail: `cannot determine commits ahead of base: ${ahead.detail}` };
  if (ahead.count === 0) {
    // A retry after a merge whose result was not recorded (a crash between the merge and the card
    // write) finds the branch already in the base: it reports that merge instead of a silent no-op.
    let existing = await existingMergeCommit({ repoRoot, branch, baseRef });
    return existing
      ? { ok: true, merged: false, alreadyMerged: true, sha: existing, detail: 'branch was already merged into base' }
      : { ok: true, merged: false, detail: 'branch has no commits ahead of base' };
  }
  let merge = await git(['merge', '--no-ff', '-m', message || `chore: merge ${branch}`, branch], repoRoot);
  if (merge.ok) {
    let head = await git(['rev-parse', 'HEAD'], repoRoot, { timeout: 5000 });
    return { ok: true, merged: true, sha: head.stdout.trim() || null };
  }
  // A conflict (or any merge that left MERGE_HEAD behind) must be aborted so the base tree is restored
  // and never left half-merged. Detect an in-progress merge and abort it.
  let inProgress = await git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], repoRoot, { timeout: 5000 });
  let conflictFiles = [];
  if (inProgress.ok) {
    let diff = await git(['diff', '--name-only', '--diff-filter=U'], repoRoot, { timeout: 10_000 });
    if (diff.ok) conflictFiles = diff.stdout.split('\n').map(s => s.trim()).filter(Boolean);
    await git(['merge', '--abort'], repoRoot, { timeout: 30_000 });
  }
  let detail = conflictFiles.length
    ? `merge conflict in: ${conflictFiles.join(', ')}`
    : `merge failed: ${(merge.stderr || merge.stdout || '').trim() || 'unknown error'}`;
  return { ok: false, conflict: conflictFiles.length > 0, detail, conflictFiles };
}

// Remove a card's worktree. Its branch is kept: card branches hold the card's commits and are left for
// a human to review or remove. Best-effort and idempotent: a missing worktree is fine. Returns { ok } —
// a failure is logged by the caller, not thrown.
export async function removeWorktree({ repoRoot, worktreePath }) {
  if (worktreePath) {
    await git(['worktree', 'remove', worktreePath, '--force'], repoRoot, { timeout: 30_000 });
    await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => {});
  }
  await git(['worktree', 'prune'], repoRoot, { timeout: 10_000 });
  return { ok: true };
}

// Remove worktrees under our prefix whose card is no longer live (deleted, or terminal/done with no live
// run). Their branches are kept. `liveCardIds` is the set of ids that may still legitimately own a worktree.
// With `owner`, a worktree marked by another installation is never reaped, and an unmarked one only when
// `reapUnmarked` is set.
export async function reapOrphanWorktrees({
  repoRoot, worktreeRoot, liveCardIds, branchPrefix = DEFAULT_BRANCH_PREFIX, owner = null, reapUnmarked = true,
}) {
  let live = liveCardIds instanceof Set ? liveCardIds : new Set(liveCardIds || []);
  let prefix = `${branchPrefix}/`;
  let removed = [];
  let managedRoot = worktreeRoot ? await realpathOrResolve(worktreeRoot) : null;
  for (let wt of await listWorktrees(repoRoot)) {
    if (!wt.branch || !wt.branch.startsWith(prefix)) continue;
    // Only reap worktrees we provisioned under the managed root.
    if (managedRoot) {
      let real = await realpathOrResolve(wt.path);
      if (real !== managedRoot && !real.startsWith(managedRoot + path.sep)) continue;
    }
    let cardId = wt.branch.slice(prefix.length);
    if (live.has(cardId)) continue;
    if (owner) {
      let marked = await readWorktreeOwner(wt.path);
      if (marked ? marked !== owner : !reapUnmarked) continue;
    }
    await removeWorktree({ repoRoot, worktreePath: wt.path });
    removed.push({ cardId, path: wt.path, branch: wt.branch });
  }
  return removed;
}

// Per-card worktree checkouts live here. NOT under `.git/`: an IDE/agent harness commonly blocks all
// writes to any `/.git/` path as a sensitive-file guard, which would stop a worker from writing into its
// own worktree. A gitignored top-level dir keeps the checkouts out of `git status` while staying inside
// the project root (so the worker, whose cwd is the worktree, can write freely) and off the `.git/` path.
export function cardWorktreeRoot(repoRoot) {
  return path.join(repoRoot, '.agent-portal-worktrees');
}

export const __testing = { sanitizeToken, worktreePathFor, branchFor };
