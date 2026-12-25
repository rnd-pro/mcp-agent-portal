import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { SHARED_BRANCH, withinCopyLimit } from './shared-copy/copy-limit.js';
import { git, plainGit } from './git-command.js';
import { checkTargetBranch, commitCardManifest } from './workflow-commit-gate.js';
import { gitlinksOf } from './workflow-commit-submodules.js';
import { fileSha256 } from './runtime-continuity/desktop-candidate-manifest.js';
import { isAncestor } from './workflow-submodule-history.js';
import { hiddenChange, statusLines, unreferencedCommit } from './worktree-changes.js';
import { submoduleWork } from './worktree-submodules.js';
import { deliverablesFolder, prepareDeliverables } from './workspace-lifecycle/deliverables.js';
import { resolveManagedLayout, resolveWorktreePath } from './workspace-lifecycle/layout.js';
import { prepareWorktreePath } from './workspace-lifecycle/worktree.js';
import { excludeInWorktree, excludeLocalArtifacts } from './workflow-worktree-excludes.js';
import {
  cardWorktreeRoot,
  isCheckoutOf,
  managedCardRoots,
  managedCopyNames,
  sanitizeToken,
} from './card-worktree-location.js';
import {
  markWorktree,
  missingFolderAbove,
  readBaseMarker,
  readOwnerMarker,
  readWorktreeOwner,
  removeStaleRecord,
  staleRecordHold,
  worktreeAdminDir,
} from './card-worktree-record.js';

export { cardWorktreeRoot } from './card-worktree-location.js';
export { readWorktreeOwner } from './card-worktree-record.js';
export { isGitRepo } from './git-command.js';
export {
  cardMergeMessage,
  commitMessageRefusal,
  reviewCardCommit,
  reviewedCommitMessage,
  verifyStoredCommitApproval,
} from './workflow-commit-gate.js';
export { runCommitReviewChecks } from './workflow-commit-review.js';

// Per-card git worktree isolation for the autonomous workflow board. Each file-mutating card runs in
// its own git worktree on a dedicated branch cut from the base ref, so concurrent cards never share an
// uncommitted working tree. The board provisions the worktree, commits its reviewed manifest to the card
// branch (commit_card) and reclaims it once the card closes with no work left. Commits run as the configured git
// identity (never an identity of the board's own), stage explicit paths, and pass every installed git hook.
// Nothing integrates a card branch into its base and nothing is pushed: mergeWorktree has no caller in the
// board, so integration stays with the human or the orchestrator that supervises the board. Card branches are
// never deleted. With isolation in force, the file-scope blocker only has to reserve files for a RUNNING run;
// a finished-but-uncommitted card holds its changes in its OWN tree, invisible to peers, so independent cards
// run fully in parallel and any real overlap surfaces at integration time.
//
// All operations are async (execFile, never execFileSync) so a slow checkout/merge on a large repo
// never freezes the reconcile loop or the single-writer ownership heartbeat. Every helper resolves to a
// structured result instead of throwing, so a transient git failure degrades a single card rather than
// crashing a reconcile pass.

const DEFAULT_BRANCH_PREFIX = 'agent-portal';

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

function branchFor(branchPrefix, cardId) {
  let token = sanitizeToken(cardId);
  // Tracker IDs can contain provider names rejected by Git hooks. Keep the full ID in the
  // worktree path and derive a stable, neutral branch suffix for those IDs.
  if (/^tracker-/i.test(token) && /codex|claude|gemini|antigravity|deepseek|opencode|openai|anthropic/i.test(token)) {
    token = `card-${createHash('sha256').update(String(cardId)).digest('hex').slice(0, 20)}`;
  }
  return `${branchPrefix}/${token}`;
}

async function branchExists(repoRoot, branch) {
  let ref = await git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot, { timeout: 5000 });
  return ref.ok;
}

/**
 * The current commit of the branch a card was cut from, or of the checkout when it was cut from a detached HEAD.
 * @param {string} repoRoot
 * @param {string|null} [baseRef]
 * @returns {Promise<string|null>} null outside a git repository
 */
export async function baseHead(repoRoot, baseRef = null) {
  if (!repoRoot) return null;
  for (let ref of [baseRef && !/^[0-9a-f]{40,64}$/.test(baseRef) ? `refs/heads/${baseRef}` : null, 'HEAD']) {
    let head = ref ? await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repoRoot, { timeout: 5000 }) : null;
    if (head?.ok) return head.stdout.trim();
  }
  return null;
}

async function refreshReusableWorktree({ worktreePath, branch, baseRef, baseSha }) {
  if (!baseRef || !baseSha) return false;
  let currentBranch = await plainGit(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath, { timeout: 5000 });
  if (!currentBranch.ok || currentBranch.stdout.trim() !== branch) return false;
  let head = await plainGit(['rev-parse', 'HEAD'], worktreePath, { timeout: 5000 });
  if (head.ok && head.stdout.trim() === baseSha) return false;

  await excludeLocalArtifacts(worktreePath);
  let status = await plainGit(['status', '--porcelain', '--ignore-submodules=none'], worktreePath, { timeout: 10_000 });
  if (!status.ok || status.stdout.trim()) return false;

  let relation = await plainGit(['rev-list', '--left-right', '--count', `${baseRef}...HEAD`], worktreePath, { timeout: 10_000, keepShallow: true });
  if (!relation.ok) return false;
  let [, aheadRaw] = relation.stdout.trim().split(/\s+/);
  let ahead = Number(aheadRaw);
  if (!Number.isFinite(ahead) || ahead > 0) return false;

  let reset = await git(['reset', '--hard', baseRef], worktreePath, { timeout: 30_000 });
  return reset.ok;
}

// The commit the checkout really starts from. A checkout that did not follow the base keeps its fork point, so the
// revision of its content does not change because other work landed on the base.
async function forkPoint(worktreePath, repoHead) {
  if (!repoHead) return null;
  let base = await git(['merge-base', repoHead, 'HEAD'], worktreePath, { timeout: 5000 });
  return base.ok ? base.stdout.trim() || repoHead : repoHead;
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
export async function linkNodeModules(repoRoot, worktreePath) {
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

// A submodule whose HEAD is the card branch keeps its commit while that commit builds on the pin: a retry after a landed
// submodule commit must not reset it to the old pin, because the card branch then no longer holds the reviewed commit.
async function submoduleState(worktreePath, subPath, branch) {
  let dir = path.join(worktreePath, subPath);
  let hasCheckout = await fs.access(path.join(dir, '.git')).then(() => true, () => false);
  if (!branch || !hasCheckout) return { dir, subPath, held: null, start: null, keep: false };
  let head = await plainGit(['rev-parse', 'HEAD'], dir, { timeout: 5000 });
  let ref = await plainGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], dir, { timeout: 5000 });
  let held = ref.ok ? ref.stdout.trim() : null;
  let pin = await plainGit(['rev-parse', '--verify', '--quiet', `:${subPath}`], worktreePath, { timeout: 5000 });
  let start = head.ok ? head.stdout.trim() : null;
  let keep = Boolean(held) && start === held && pin.ok && await isAncestor(dir, pin.stdout.trim(), held);
  return { dir, subPath, held, start, keep, pin: pin.stdout.trim() };
}

// Commits the new pin does not contain move to a branch of their own: those of the card branch, so the card can commit on
// the pin, and those of a detached HEAD, which no ref held. Returns what the card has to know.
async function setAsideUnmerged({ dir, subPath, held, start, pin }, branch) {
  if (!start) return [];
  let head = await plainGit(['rev-parse', 'HEAD'], dir, { timeout: 5000 });
  if (head.stdout.trim() !== pin) return [`submodule ${subPath} could not be moved to its pin ${pin}; it stays at ${head.stdout.trim()}`];
  let notices = [];
  let keep = async (sha, freeBranch) => {
    let kept = `${branch}-kept-${sha.slice(0, 12)}`;
    let created = await git(['update-ref', `refs/heads/${kept}`, sha], dir, { timeout: 5000 });
    if (created.ok && freeBranch) await git(['update-ref', '-d', `refs/heads/${branch}`, sha], dir, { timeout: 5000 });
    notices.push(`submodule ${subPath} moved to its pin ${pin}, which does not contain the earlier work ${sha} of this card; ${created.ok
      ? `that work is kept on branch ${kept} of the submodule`
      : 'no branch could be made for it, so save that commit before Git removes it'}`);
  };
  if (start !== held && !await isAncestor(dir, start, pin) && !(held && await isAncestor(dir, start, held))) await keep(start, false);
  if (held && !await isAncestor(dir, held, pin)) await keep(held, true);
  return notices;
}

// A pinned commit that was saved from a lost worktree may be only in the base repository, under refs/rescued.
async function fetchRescuedPins(repoRoot, worktreePath, states) {
  let rescued = await plainGit(['for-each-ref', '--count=1', 'refs/rescued'], repoRoot);
  if (!rescued.stdout.trim()) return false;
  let found = false;
  for (let { dir, subPath } of states) {
    if (!await fs.access(path.join(dir, '.git')).then(() => true, () => false)) continue;
    let pin = (await plainGit(['rev-parse', '--verify', '--quiet', `:${subPath}`], worktreePath)).stdout.trim();
    if (!pin || (await plainGit(['cat-file', '-e', `${pin}^{commit}`], dir)).ok) continue;
    let fetched = await git(['-c', 'uploadpack.allowAnySHA1InWant=true', 'fetch', '-q', '--no-tags', repoRoot, pin], dir);
    found ||= fetched.ok;
  }
  return found;
}

// A fresh worktree checks out gitlinks as empty directories: without their submodules a card whose
// tests import a submodule path fails ERR_MODULE_NOT_FOUND, pushing workers into copy-in workarounds
// that then leak into the auto-commit. Each submodule is cloned from the base checkout's own submodule
// (no network), not from the recorded URL: that URL can be a local path to another checkout whose HEAD
// is not the pinned revision, so the pinned commit would be missing, `update` would fail and the card
// would silently keep the clone-time HEAD, a different source than the project worktree runs against.
// Best-effort like linkNodeModules: a repo without submodules is a fast no-op.
async function initSubmodules(repoRoot, worktreePath, branch) {
  let hasModules = await fs.access(path.join(worktreePath, '.gitmodules')).then(() => true, () => false);
  if (!hasModules) return [];
  let listed = await git(
    ['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'],
    worktreePath, { timeout: 5000 },
  );
  let urlOverrides = [];
  let submodulePaths = [];
  for (let line of listed.ok ? listed.stdout.split('\n') : []) {
    let match = line.match(/^submodule\.(.+)\.path (.+)$/);
    if (!match) continue;
    submodulePaths.push(match[2]);
    let baseSubmodule = path.join(repoRoot, match[2]);
    let isCheckedOut = await fs.access(path.join(baseSubmodule, '.git')).then(() => true, () => false);
    if (isCheckedOut) urlOverrides.push('-c', `submodule.${match[1]}.url=${baseSubmodule}`);
  }
  let indexed = await gitlinksOf(worktreePath, submodulePaths);
  if (!indexed.ok) return [];
  let states = await Promise.all(indexed.paths.map(subPath => submoduleState(worktreePath, subPath, branch)));
  let toUpdate = states.filter(state => !state.keep);
  if (!toUpdate.length) return [];
  let update = () => git(
    [
      '-c', 'protocol.file.allow=always', '-c', 'uploadpack.allowAnySHA1InWant=true',
      ...urlOverrides, 'submodule', 'update', '--init', '--recursive', '--', ...toUpdate.map(state => state.subPath),
    ],
    worktreePath, { timeout: 300_000 },
  );
  let updated = await update();
  if (!updated.ok && await fetchRescuedPins(repoRoot, worktreePath, toUpdate)) await update();
  let notices = [];
  for (let state of toUpdate) notices.push(...await setAsideUnmerged(state, branch));
  return notices;
}

// The card worktree root stays out of the base repo's `git status` even when the repo does not ignore it:
// a root inside the repo is listed in the repo's local exclude file (shared by all its worktrees).
export async function excludeWorktreeRoot(repoRoot, worktreeRoot) {
  let relative = path.relative(await realpathOrResolve(repoRoot), await realpathOrResolve(worktreeRoot));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return;
  await excludeInWorktree(repoRoot, `/${relative.split(path.sep).join('/')}/`);
}

/**
 * Create a card branch and checkout, or reuse the same installation's checkout.
 * @param {object} params
 * @param {string} params.repoRoot
 * @param {string} params.worktreeRoot the folder for copies without a workspace root
 * @param {string} params.cardId
 * @param {string} [params.branchPrefix]
 * @param {string|null} [params.owner]
 * @param {string|null} [params.existingBranch]
 * @param {string|null} [params.projectsRoot] the workspace root whose managed folder takes a new copy
 * @param {string|null} [params.recordedPath] where the card's copy was last time
 * @param {string|null} [params.heldBaseSha] base of the audited artifact while its commit decision is open
 * @returns {Promise<{ok: true, path: string, branch: string, baseRef: string|null,
 *   baseSha: string|null, reused: boolean, submoduleNotices: string[]}|{ok: false, error: string}>}
 *   `submoduleNotices` names submodule work of the card that its new pin does not contain
 */
export async function provisionWorktree({
  repoRoot, worktreeRoot, cardId, branchPrefix = DEFAULT_BRANCH_PREFIX, owner = null, existingBranch = null,
  heldBaseSha = null, projectsRoot = null, recordedPath = null,
}) {
  if (!repoRoot || !worktreeRoot || !cardId) {
    return { ok: false, error: 'provisionWorktree requires repoRoot, worktreeRoot and cardId' };
  }
  let neutralBranch = branchFor(branchPrefix, cardId);
  let legacyBranch = `${branchPrefix}/${sanitizeToken(cardId)}`;
  if (existingBranch != null && existingBranch !== neutralBranch && existingBranch !== legacyBranch) {
    return { ok: false, error: 'existing branch does not match the card branch' };
  }
  let branch = existingBranch ?? neutralBranch;
  if (branch !== neutralBranch && !(await branchExists(repoRoot, branch))) {
    return { ok: false, error: 'legacy card branch does not exist' };
  }

  // Reuse an already-registered worktree (by branch — unique per card — or by realpath) so a re-run /
  // restart attaches to the card's existing tree instead of failing on a duplicate add. A tree made before the
  // workspace root was set or changed stays where it is.
  let registered = await listWorktrees(repoRoot);
  let repositoryPath = path.join(worktreeRoot, sanitizeToken(cardId));
  let managed = projectsRoot ? await managedCopyNames(repoRoot, cardId) : null;
  let knownPaths = await Promise.all([
    repositoryPath,
    managed && resolveWorktreePath(resolveManagedLayout(projectsRoot), managed.projectId, managed.taskId),
    recordedPath,
  ].filter(Boolean).map(realpathOrResolve));
  let existing = null;
  for (let wt of registered) {
    if (wt.branch === branch || knownPaths.includes(await realpathOrResolve(wt.path))) { existing = wt; break; }
  }
  if (existing) {
    // A worktree created before neutral suffixes were introduced keeps its original branch.
    if (existingBranch == null && existing.branch === legacyBranch) {
      branch = existing.branch;
    }
    if (existing.branch !== branch) {
      return { ok: false, error: `worktree ${existing.path} is on ${existing.branch ?? 'a detached HEAD'}, expected ${branch}` };
    }
  }
  let knownPath = existing?.path ?? recordedPath;
  let missing = knownPath && await missingFolderAbove(knownPath);
  if (missing) {
    return {
      ok: false,
      error: `${missing} is not available, and the card has its worktree there (${knownPath}). Connect or restore it. If its worktrees are really gone, create the folder ${path.dirname(knownPath)} and retry`,
    };
  }
  if (existing) {
    if (await fs.lstat(existing.path).then(() => true, error => error.code !== 'ENOENT')) {
      if (!await isCheckoutOf(repoRoot, existing.path, branch)) {
        return { ok: false, error: `${existing.path} is not the checkout of ${branch}` };
      }
      if (await readWorktreeOwner(existing.path) !== owner) {
        return { ok: false, error: 'Cannot reuse a worktree with missing or different ownership.' };
      }
      let baseRef = await resolveBaseRef(repoRoot);
      let repoHead = (await git(['rev-parse', 'HEAD'], repoRoot, { timeout: 5000 })).stdout.trim() || null;
      await linkNodeModules(repoRoot, existing.path);
      if (!heldBaseSha) await refreshReusableWorktree({ worktreePath: existing.path, branch, baseRef, baseSha: repoHead });
      let baseSha = heldBaseSha ?? await forkPoint(existing.path, repoHead);
      await linkNodeModules(repoRoot, existing.path);
      let submoduleNotices = await initSubmodules(repoRoot, existing.path, branch);
      if (owner) await markWorktree(existing.path, { owner, repoRoot, baseRef });
      await excludeWorktreeRoot(repoRoot, path.dirname(existing.path));
      return { ok: true, path: await realpathOrResolve(existing.path), branch, baseRef, baseSha, reused: true, submoduleNotices };
    }
    let hold = await staleRecordHold({ repoRoot, worktreePath: existing.path, owner });
    if (hold) return { ok: false, error: hold };
  }

  let baseRef = await resolveBaseRef(repoRoot);
  if (!baseRef) return { ok: false, error: 'cannot resolve base ref (no commits / not a git repo)' };
  let baseSha = (await git(['rev-parse', 'HEAD'], repoRoot, { timeout: 5000 })).stdout.trim() || null;

  let worktreePath = repositoryPath;
  try {
    if (managed) worktreePath = await prepareWorktreePath({ projectsRoot, ...managed });
    else await fs.mkdir(worktreeRoot, { recursive: true });
  } catch (err) {
    return { ok: false, error: `cannot create worktree root: ${err.message}` };
  }

  let hasBranch = await branchExists(repoRoot, branch);
  if (branch !== neutralBranch && !hasBranch) {
    return { ok: false, error: 'legacy card branch does not exist' };
  }
  // Only now, when nothing else can refuse the new worktree.
  let kept = existing && await removeStaleRecord(repoRoot, existing.path);
  if (kept) return { ok: false, error: kept };
  let limited = await withinCopyLimit(repoRoot, () => git(['worktree', 'add', ...(hasBranch
    ? [worktreePath, branch] : ['-b', branch, worktreePath, baseRef])], repoRoot));
  if (limited.refusal !== null) return { ok: false, error: limited.refusal };
  let add = limited.value;
  if (!add.ok) {
    return { ok: false, error: `git worktree add failed: ${(add.stderr || add.stdout || '').trim()}` };
  }
  await excludeWorktreeRoot(repoRoot, path.dirname(worktreePath));
  if (owner) await markWorktree(worktreePath, { owner, repoRoot, baseRef });
  await linkNodeModules(repoRoot, worktreePath);
  let submoduleNotices = await initSubmodules(repoRoot, worktreePath, branch);
  return { ok: true, path: await realpathOrResolve(worktreePath), branch, baseRef, baseSha, reused: false, submoduleNotices };
}

// Stage the reviewed manifest and commit it onto the card branch through the /commit gate. The gate
// refuses private evidence, a target-branch mismatch, a missing approval or drift (see
// workflow-commit-gate.js). "Nothing to commit" is a benign no-op, which is also the crash-retry path.
/**
 * @param {{ worktreePath: string, repoRoot: string, baseRef: string, approval?: object|null, cardId: string, title?: string|null }} input
 * @returns {Promise<{ ok: boolean, committed: boolean, reason?: string, revalidate?: boolean, sha?: string|null, paths?: string[], leftOutside?: string[], checks?: object }>}
 */
export async function commitWorktree({ worktreePath, repoRoot, baseRef, approval = null, cardId, title }) {
  if (!worktreePath) return { ok: false, committed: false, reason: 'no worktree path' };
  // Idempotent on a removed worktree: if a prior pass already committed + merged + removed the tree and
  // then crashed before the card was marked done, the re-entry finds no directory — treat it as "already
  // committed" so merge (already-up-to-date) and close can still complete instead of wedging the card.
  try {
    await fs.access(worktreePath);
  } catch {
    return { ok: true, committed: false, reason: 'worktree already removed' };
  }
  return commitCardManifest({ worktreePath, repoRoot, baseRef, approval, cardId, title });
}

/**
 * Where the result files of a card are kept, outside its worktree and outside Git: the managed artifacts folder of the
 * projects root, or without one the evidence folder of the repository.
 * @param {string} repoRoot
 * @param {string} cardId
 * @param {string|null} [projectsRoot]
 * @returns {import('./workspace-lifecycle/deliverables.js').DeliverablesFolder}
 */
export function cardOutputsFolder(repoRoot, cardId, projectsRoot = null) {
  let card = sanitizeToken(cardId);
  if (projectsRoot) return deliverablesFolder(projectsRoot, sanitizeToken(path.basename(repoRoot)), card);
  let base = evidenceRoot(repoRoot);
  return { base, dir: path.join(base, card) };
}

// Shares the managed root with the checkouts but holds the only copies of result files: never a checkout to remove.
function evidenceRoot(repoRoot) {
  return path.join(cardWorktreeRoot(repoRoot), 'evidence');
}

async function isInEvidence(repoRoot, dir) {
  let [root, target] = await Promise.all([evidenceRoot(repoRoot), dir].map(realpathOrResolve));
  return target === root || target.startsWith(root + path.sep);
}

// Copy the private evidence a card left in its worktree (never committed) to a folder outside Git, before the worktree
// is removed. Idempotent: a retry copies the same files again. A file gets its name there only when its copy is complete
// and, with `hashOf`, holds the expected bytes.
/**
 * @param {{ dir: string, projectsRoot?: string|null, worktreePath: string, paths?: string[],
 *   hashOf?: (path: string) => string }} input `projectsRoot` when `dir` is in its managed folder; `hashOf` gives the
 *   expected SHA-256 of a file
 * @returns {Promise<{ ok: boolean, dir?: string|null, paths?: string[], detail?: string }>}
 */
export async function preserveCardEvidence({ dir, projectsRoot = null, worktreePath, paths, hashOf }) {
  if (!paths?.length) return { ok: true, dir: null, paths: [] };
  try {
    if (projectsRoot) await prepareDeliverables(projectsRoot);
    for (let rel of paths) {
      let target = path.join(dir, rel);
      await fs.mkdir(path.dirname(target), { recursive: true });
      let partial = path.join(path.dirname(target), `.partial-${randomUUID()}`);
      try {
        await fs.copyFile(path.join(worktreePath, rel), partial, constants.COPYFILE_EXCL);
        if (hashOf && await fileSha256(partial) !== hashOf(rel)) throw new Error(`${rel} changed`);
        await fs.rename(partial, target);
      } finally {
        await fs.rm(partial, { force: true });
      }
    }
  } catch (err) {
    return { ok: false, dir, detail: `copy to ${dir} failed: ${err.message}` };
  }
  return { ok: true, dir, paths };
}

// The merge brings in exactly the commit the /commit gate approved: when an approved commit is given, the
// branch's commits beyond base must be that commit alone. A retry without an approved commit is unchecked.
async function branchMatchesApprovedCommit({ repoRoot, branch, baseRef, approvedCommit }) {
  if (!approvedCommit) return { ok: true };
  let res = await plainGit(['rev-list', `${baseRef}..${branch}`], repoRoot, { timeout: 10_000, keepShallow: true });
  if (!res.ok) return { ok: false, detail: `git rev-list ${baseRef}..${branch} failed: ${(res.stderr || '').trim()}` };
  let ahead = res.stdout.split('\n').map(line => line.trim()).filter(Boolean);
  if (ahead.length !== 1 || ahead[0] !== approvedCommit) {
    return { ok: false, detail: `branch ${branch} has commits beyond the approved commit ${approvedCommit}: ${ahead.join(', ')}` };
  }
  return { ok: true };
}

// Count commits on the card branch ahead of the base ref — whether there is anything to merge.
// A failed count is NOT "nothing to merge": conflating them would let the publish tail close a card
// whose branch still holds unmerged commits. Resolves { ok:true, count } or { ok:false, detail }.
export async function branchAheadOfBase({ repoRoot, branch, baseRef }) {
  if (!baseRef) return { ok: false, count: null, detail: 'no base ref to count against' };
  let res = await plainGit(['rev-list', '--count', `${baseRef}..${branch}`], repoRoot, { timeout: 10_000, keepShallow: true });
  if (!res.ok) {
    return { ok: false, count: null, detail: `git rev-list ${baseRef}..${branch} failed: ${(res.stderr || res.stdout || '').trim() || 'unknown error'}` };
  }
  return { ok: true, count: Number(res.stdout.trim()) || 0 };
}

// The remote-tracking branches that prove a merge, as they were last fetched: the one the base branch follows, the one
// of the same name, and the default branch of the remote. The base checkout may stay on an old branch while finished
// work reaches the default one. A repository without a remote has only its own branch.
async function fetchedBaseRefs({ repoRoot, baseRef }) {
  let base = baseRef ?? await resolveBaseRef(repoRoot);
  let remotes = await plainGit(['remote'], repoRoot);
  if (!base || !remotes.ok) return [];
  if (!remotes.stdout.trim()) return [base];
  let followed = await plainGit(['for-each-ref', '--format=%(upstream) %(upstream:remotename)', `refs/heads/${base}`], repoRoot);
  let [upstream = '', remote = ''] = followed.stdout.trim().split(' ');
  let origin = remote && remote !== '.' ? remote : 'origin';
  let main = await plainGit(['symbolic-ref', '--quiet', `refs/remotes/${origin}/HEAD`], repoRoot);
  let found = [];
  for (let ref of new Set([upstream, `refs/remotes/origin/${base}`, main.stdout.trim()])) {
    if (!ref.startsWith('refs/remotes/')) continue;
    if ((await plainGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repoRoot)).ok) found.push(ref);
  }
  return found;
}

// Why the commits of the branch do not count as merged, or null when one of the bases has them all.
async function unmergedWork({ repoRoot, branch, bases }) {
  let failure = null;
  for (let baseRef of bases) {
    let ahead = await branchAheadOfBase({ repoRoot, branch, baseRef });
    if (ahead.ok && ahead.count === 0) return null;
    if (!ahead.ok) failure ??= ahead.detail;
  }
  if (failure) return { code: 'unreadable', detail: failure };
  return { code: 'unmerged', detail: `its branch has commits not merged into ${bases.join(' or ')}` };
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
export async function mergeWorktree({ repoRoot, branch, baseRef, message, approvedCommit = null }) {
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
  let target = await checkTargetBranch({ repoRoot, targetBranch: baseRef });
  if (!target.ok) return { ok: false, conflict: false, detail: target.reason };
  let tied = await branchMatchesApprovedCommit({ repoRoot, branch, baseRef, approvedCommit });
  if (!tied.ok) return { ok: false, conflict: false, detail: tied.detail };
  let merge = await git(['merge', '--no-ff', '-m', message || 'chore: merge card worktree', branch], repoRoot);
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

// The work of the checkout itself a removal would lose (uncommitted changes, commits not on the base), or null.
async function heldWorkOf({ repoRoot, worktreePath, branch, bases, owner, adminDir }) {
  if (!adminDir || await readOwnerMarker(adminDir) !== owner) {
    return { code: 'ownership', detail: 'the worktree owner is missing or different' };
  }
  let ref = await git(['symbolic-ref', '--quiet', 'HEAD'], worktreePath, { timeout: 5000 });
  if (!branch || !ref.ok || ref.stdout.trim() !== `refs/heads/${branch}`) {
    return { code: 'branch', detail: 'the checked-out branch differs from the card record' };
  }
  if (branch === SHARED_BRANCH) return { code: 'shared', detail: 'several cards work in this copy; the board never removes it' };
  if ((await statusLines(worktreePath)).length) {
    return { code: 'uncommitted', detail: 'the checkout or a submodule has changes or untracked files' };
  }
  let hidden = await hiddenChange(worktreePath);
  if (hidden) return { code: 'uncommitted', detail: `${hidden} has changes that an index flag hides from git status` };
  // Checkouts and result files of cards whose base repo is this checkout. Git ignores the folder.
  if (await fs.access(cardWorktreeRoot(worktreePath)).then(() => true, error => error.code !== 'ENOENT')) {
    return { code: 'nested', detail: 'it holds worktrees or result files of other cards' };
  }
  let unmerged = await unmergedWork({ repoRoot, branch, bases });
  if (unmerged) return unmerged;
  let commit = await unreferencedCommit(worktreePath);
  return commit ? { code: 'unreferenced', detail: `commit ${commit.slice(0, 12)} was made in it and is on no branch or tag` } : null;
}

// Everything a removal would lose. Git removes a checkout with submodules only by force and then checks nothing, so that
// needs the mark of the installation in every case.
async function examineWorktree(worktree) {
  let adminDir = await worktreeAdminDir(worktree.worktreePath);
  let held = await heldWorkOf({ ...worktree, adminDir }).catch(error => ({ code: 'unreadable', detail: error.message }));
  if (held) return { held, force: false };
  let submodules = await submoduleWork({ ...worktree, adminDir });
  if (submodules.initialized && !worktree.owner) {
    return { held: { code: 'ownership', detail: 'a checkout with submodules needs a known owner' }, force: false };
  }
  return { held: submodules.held, force: submodules.initialized };
}

/**
 * Remove a card's checkout only when it holds no work. Keep its branch in every case.
 * @param {object} params
 * @param {string} params.repoRoot
 * @param {string|null} params.worktreePath
 * @param {string|null} [params.branch]
 * @param {string|null} [params.baseRef]
 * @param {string|null} [params.owner] installation that provisioned the checkout
 * @param {boolean} [params.published] remove it only when a fetched branch of the base has its commits
 * @param {{ dir?: string, files?: { path: string, sha256: string }[] }|null} [params.keptOutputs] result files already copied
 * @param {() => boolean} [params.mayRemove] asked directly before the removal, after the checks took their time
 * @returns {Promise<{ok: boolean, removed: boolean, kept: boolean, path: string|null,
 *   branch: string|null, code?: string, detail?: string}>}
 */
export async function removeWorktree({
  repoRoot, worktreePath, branch = null, baseRef = null, owner = null, published = false, keptOutputs = null, mayRemove = () => true,
}) {
  let removed = { ok: true, removed: true, kept: false, path: worktreePath || null, branch };
  if (!worktreePath) return removed;
  let keep = held => ({ ok: true, removed: false, kept: true, path: worktreePath, branch, ...held });
  try {
    await fs.access(worktreePath);
  } catch (error) {
    let missing = await missingFolderAbove(worktreePath);
    if (missing) return keep({ code: 'unreadable', detail: `${missing} is not available, so the checkout cannot be checked` });
    if (error.code === 'ENOENT') return removed;
    return keep({ code: 'unreadable', detail: 'cannot access the checkout' });
  }
  if (await isInEvidence(repoRoot, worktreePath)) return keep({ code: 'evidence', detail: 'it is in the folder of kept result files' });
  let bases = await fetchedBaseRefs({ repoRoot, baseRef });
  if (published && !bases.length) return keep({ code: 'unmerged', detail: 'its base has no branch fetched from a remote' });
  if (!published) bases = [...new Set([baseRef ?? await resolveBaseRef(repoRoot), ...bases])];
  let worktree = { repoRoot, worktreePath, branch, bases, owner, keptOutputs };
  let { held, force } = await examineWorktree(worktree);
  // The checks take a while, and Git itself does not ask about ignored files.
  if (!held) ({ held, force } = await examineWorktree(worktree));
  if (held) return keep(held);
  if (!mayRemove()) return keep({ code: 'changed', detail: 'the card changed during the checks' });
  let removal = await git(['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath], repoRoot, { timeout: 60_000 });
  if (removal.ok) return removed;
  let detail = (removal.stderr || removal.stdout).trim();
  return keep({ code: 'unreadable', detail: `git refused to remove it: ${detail}` });
}

/**
 * Remove inactive card checkouts under the folders for card copies while preserving their branches. Each is judged by the
 * checkout and ref it was cut from: every checkout of the repository lists them all.
 * @param {object} params
 * @param {string} params.repoRoot
 * @param {string} params.worktreeRoot
 * @param {string[]} [params.projectsRoots] workspace roots whose managed folders may hold copies of this repository
 * @param {(cardId: string, worktreePath: string) => boolean} params.isLive asked before the checks and again directly before each removal
 * @param {string} [params.branchPrefix]
 * @param {string|null} [params.owner]
 * @param {boolean} [params.reapUnmarked]
 * @param {((entry: object) => void)|null} [params.onRetained]
 * @param {((path: string) => boolean)|null} [params.skip] checkouts not to examine in this pass
 * @returns {Promise<Array<{cardId: string, path: string, branch: string}>>}
 */
export async function reapOrphanWorktrees({
  repoRoot, worktreeRoot, isLive, branchPrefix = DEFAULT_BRANCH_PREFIX, owner = null,
  reapUnmarked = owner === null, onRetained = null, skip = null, projectsRoots = [],
}) {
  let prefix = `${branchPrefix}/`;
  let removed = [];
  let [ownRoot, ...sharedRoots] = worktreeRoot
    ? await Promise.all([worktreeRoot, ...await managedCardRoots(repoRoot, projectsRoots)].map(realpathOrResolve))
    : [];
  for (let wt of await listWorktrees(repoRoot)) {
    if (!wt.branch || !wt.branch.startsWith(prefix)) continue;
    // Only reap worktrees we provisioned under one of the folders for card copies.
    let real = await realpathOrResolve(wt.path);
    let isBelow = root => real === root || real.startsWith(root + path.sep);
    let isShared = sharedRoots.some(isBelow);
    if (ownRoot && !isBelow(ownRoot) && !isShared) continue;
    let suffix = wt.branch.slice(prefix.length);
    let pathId = path.basename(wt.path);
    let cardId = branchFor(branchPrefix, pathId) === wt.branch ? pathId : suffix;
    if (isLive(cardId, wt.path) || skip?.(wt.path)) continue;
    let adminDir = await worktreeAdminDir(wt.path);
    let marked = await readOwnerMarker(adminDir);
    if (marked ? marked !== owner : !reapUnmarked) continue;
    let base = await readBaseMarker(adminDir);
    // In the folder of one repository its checkout is the base; elsewhere in the shared one it may be any checkout.
    if (!base && isShared && !isBelow(ownRoot)) continue;
    let result = await removeWorktree({
      repoRoot: base?.repoRoot ?? repoRoot,
      baseRef: base?.baseRef ?? null,
      worktreePath: wt.path,
      branch: wt.branch,
      owner: marked,
      mayRemove: () => !isLive(cardId, wt.path),
    });
    if (result.code === 'changed') continue;
    if (result.kept) {
      onRetained?.({ cardId, ...result });
      continue;
    }
    removed.push({ cardId, path: wt.path, branch: wt.branch });
  }
  return removed;
}

export const __testing = { branchFor };
