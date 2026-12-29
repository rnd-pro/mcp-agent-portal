import { createHash } from 'node:crypto';
import { checkPassed, textArray } from '../iso/workflow-board.js';
import { decidingAudit } from './card-audits.js';
import { plainGit } from './git-command.js';
import { independentAuditOf } from './owner-controls/independent-audit.js';
import { isCommitForbiddenPath } from './workflow-commit-policy.js';
import {
  changedPaths, commitStaged, sameFileSet, scratchTreeOf, splitChangedPaths, stagedPaths, stageManifest, withIndexRollback, withScratchIndex,
} from './workflow-commit-changes.js';
import {
  commitSubmodules, gitlinksOf, reviewSubmodules, splitSubmoduleManifest, treeDiffersOnlyAtPins,
} from './workflow-commit-submodules.js';
import { excludeLocalArtifacts } from './workflow-worktree-excludes.js';

export { changedPaths, splitChangedPaths };

// The /commit gate for card worktrees. A card commit stages only the reviewed manifest: an explicit allowlist
// of paths recorded on the card, never a sweep of every changed path. Anything else stays in the worktree
// and is reported as left outside. The gate refuses forbidden paths (private evidence, secrets, scratch),
// a target-branch mismatch, a missing review check, an approval that does not match the audited revision,
// and a staged tree, base or file set that drifted from the approval. A refused commit leaves the index as
// it found it.

export const REQUIRED_COMMIT_CHECKS = ['stagedStat', 'artifacts'];

const COMMIT_SUBJECT_MAX = 72;

const NO_MANIFEST_REASON = 'no reviewed commit manifest is recorded for the card; review the change with /commit and record its paths';
const NO_APPROVAL_REASON = 'no commit approval is recorded for the card; review the change with /commit';

/**
 * @param {unknown} manifest
 * @returns {string|null} why the manifest cannot be committed, or null when it holds only allowed paths
 */
export function manifestRefusal(manifest) {
  if (manifest !== undefined && manifest !== null && !Array.isArray(manifest)) return NO_MANIFEST_REASON;
  let forbidden = (manifest ?? []).filter(file => typeof file !== 'string' || isCommitForbiddenPath(file));
  return forbidden.length ? `forbidden paths in the commit manifest: ${forbidden.join(', ')}` : null;
}

// In a copy that several cards share the index is nobody's review: the commit is made on an index of its own.
async function inspectManifest(worktreePath, manifest, { isShared = false, assigned = false } = {}) {
  if (!assigned) await excludeLocalArtifacts(worktreePath);
  let changed = await changedPaths(worktreePath);
  if (!changed.ok) return { ok: false, reason: `git status failed: ${changed.detail}` };
  let split = splitChangedPaths(changed.entries, manifest);
  let staged = isShared || assigned ? { ok: true, paths: [] } : await stagedPaths(worktreePath);
  if (!staged.ok) return { ok: false, reason: `git diff --cached failed: ${staged.detail}` };
  let listed = new Set(manifest);
  return {
    ok: true,
    manifest: split.manifest,
    leftOutside: split.leftOutside,
    missing: split.missing,
    unexpectedStaged: staged.paths.filter(file => !listed.has(file)),
  };
}

/**
 * @param {{ targetBranch?: string|null, repoRoot: string }} input
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function checkTargetBranch({ repoRoot, targetBranch }) {
  if (!targetBranch) return { ok: false, reason: 'no target branch recorded for the card' };
  let current = await plainGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { timeout: 5000 });
  if (!current.ok) return { ok: false, reason: `cannot read the checked-out branch: ${(current.stderr || '').trim()}` };
  let name = current.stdout.trim();
  // A card cut from a detached checkout records its commit (resolveBaseRef).
  if (name === 'HEAD' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(targetBranch)) {
    let head = await plainGit(['rev-parse', '--verify', 'HEAD^{commit}'], repoRoot, { timeout: 5000 });
    if (!head.ok) return { ok: false, reason: `cannot read the checked-out commit: ${(head.stderr || '').trim()}` };
    name = head.stdout.trim();
  }
  if (name !== targetBranch) {
    return { ok: false, reason: `target branch mismatch: the card targets ${targetBranch} but the base checkout is on ${name}` };
  }
  return { ok: true };
}

/**
 * The approval may only be built from an approved independent audit of the exact revision now present.
 * @param {{ status?: string, artifactRevision?: string|null }|null|undefined} audit
 * @param {string|null} revision the current working revision key of the card worktree
 * @returns {string|null} why the review must wait for a fresh audit, or null
 */
export function auditRefusal(audit, revision) {
  if (!audit) return 'no approved independent audit of this card';
  if (audit.status !== 'approved') return `no approved independent audit of this card (the newest one: ${audit.status})`;
  if (!revision) return 'the card worktree revision cannot be read';
  if (revision !== audit.artifactRevision) {
    return `the artifacts changed after the audit (${audit.artifactRevision ?? 'unknown'} -> ${revision})`;
  }
  return null;
}

/**
 * The audit the /commit gate reads for a card: the newest one on the given revision, the owner's request_audit or the
 * board's own (card-audits.js). Without any on that revision, the owner's audit or the board PASS is returned so the gate
 * can say why it refuses.
 * @param {{ metadata?: object }} card
 * @param {Record<string, any>|null|undefined} checks the card's checks record
 * @param {object[]} runs the card's runs
 * @param {string|null} [revision] the card worktree revision the commit would ship
 * @param {number|null} [checkedAt] when the checks record was last written
 * @returns {{ id?: string, status: string, artifactRevision?: string|null, scopeRevision?: string, commit?: string|null, signedBy?: string, source?: string, at?: number|null }|null}
 */
export function commitAuditOf(card, checks, runs, revision = null, checkedAt = null) {
  let owner = independentAuditOf(card);
  let board = boardPassOf(card, checks);
  let approvals = [
    owner?.status === 'approved' ? { ...owner, source: 'owner', at: Number(owner.completedAt ?? 0) } : null,
    board,
  ];
  let deciding = decidingAudit({ card, check: checks?.audit, runs, approvals, revision, checkedAt });
  return deciding && deciding.source !== 'owner' ? deciding : owner ?? board;
}

/**
 * The board's own audit PASS counts only when a reviewer other than every implementer signed it and it recorded
 * the worktree revision it passed; a daemon self-sign never counts.
 * @param {{ metadata?: object }} card
 * @param {Record<string, unknown>|null|undefined} checks the card's checks record
 * @returns {(import('./card-audits.js').CardAudit & { commit: string|null, signedBy: string })|null}
 */
function boardPassOf(card, checks) {
  let entry = checks?.audit;
  if (!checkPassed(entry) || typeof entry !== 'object') return null;
  let auditor = typeof entry.signedBy === 'string' ? entry.signedBy : null;
  if (!independentReviewer(card, auditor)) return null;
  return {
    status: 'approved',
    artifactRevision: typeof entry.artifactRevision === 'string' ? entry.artifactRevision : null,
    commit: typeof entry.commit === 'string' ? entry.commit : null,
    signedBy: auditor,
    source: 'board',
    at: typeof entry.at === 'number' ? entry.at : 0,
  };
}

/**
 * @param {{metadata?: object}} card
 * @param {string|null} reviewer
 * @returns {boolean} whether the reviewer is separate from every recorded producer
 */
export function independentReviewer(card, reviewer) {
  return Boolean(reviewer && reviewer !== 'daemon') && ![
    ...textArray(card?.metadata?.executedBy),
    ...textArray(card?.metadata?.executedByAgents),
    ...textArray(card?.metadata?.implementedByAgents),
  ].includes(reviewer);
}

/**
 * @param {unknown} approval
 * @returns {string[]} required check names without a passing result
 */
export function missingCommitChecks(approval) {
  let checks = approval && typeof approval === 'object' ? approval.checks ?? {} : {};
  return REQUIRED_COMMIT_CHECKS.filter(name => checks[name]?.ok !== true);
}

const CONVENTIONAL_SUBJECT = /^[a-z]+(\([^)]+\))?!?: \S/;
const FILE_COUNT_SUBJECT = /: (update|add|remove) \d+ files?$/;
const PROHIBITED_MESSAGE_WORD = /codex/i;

/**
 * The card id a commit message may carry: an id with a provider name becomes a neutral one.
 * @param {unknown} cardId
 * @returns {string}
 */
export function cardAlias(cardId) {
  let token = String(cardId ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[-.]+/, '') || 'card';
  if (PROHIBITED_MESSAGE_WORD.test(token) || (/^tracker-/i.test(token) && /claude|gemini|antigravity|deepseek|opencode|openai|anthropic/i.test(token))) {
    return `card-${createHash('sha256').update(String(cardId)).digest('hex').slice(0, 20)}`;
  }
  return String(cardId);
}

/**
 * A reviewed subject must describe the change: Conventional Commits, within the length limit, not a bare
 * file count and not a copy of the card title. The reviewer writes it from the diff at the /commit review.
 * @param {{ subject?: unknown, body?: unknown }|null|undefined} message
 * @param {string|null} [title]
 * @returns {string|null} why the message cannot be committed, or null
 */
export function commitMessageRefusal(message, title = null) {
  let subject = typeof message?.subject === 'string' ? message.subject.trim() : '';
  if (PROHIBITED_MESSAGE_WORD.test(subject) || PROHIBITED_MESSAGE_WORD.test(String(message?.body ?? ''))) {
    return 'commit message contains a prohibited provider name; describe the change using neutral terms';
  }
  if (!subject) return 'no reviewed commit message; write a descriptive Conventional Commits subject from the diff';
  if (!CONVENTIONAL_SUBJECT.test(subject)) return `commit subject is not Conventional Commits: ${subject}`;
  if (subject.length > COMMIT_SUBJECT_MAX) return `commit subject is longer than ${COMMIT_SUBJECT_MAX} characters: ${subject}`;
  if (FILE_COUNT_SUBJECT.test(subject)) return `commit subject only counts files; describe the change: ${subject}`;
  if (title && subject.toLowerCase() === String(title).trim().toLowerCase()) {
    return 'commit subject copies the card title; describe the change from the diff';
  }
  return null;
}

/**
 * The commit message of a reviewed approval: the reviewed subject and body, then the card trailer.
 * @param {{ message: { subject: string, body?: string } }} approval
 * @param {string} cardId
 * @returns {string}
 */
export function reviewedCommitMessage(approval, cardId) {
  let subject = approval.message.subject.trim();
  let body = String(approval.message.body ?? '').trim();
  return `${subject}\n\n${body ? `${body}\n\n` : ''}Card: ${cardAlias(cardId)}\n`;
}

/**
 * @param {{ title?: string|null, cardId: string, branch: string, baseRef?: string|null }} input
 * @returns {string}
 */
export function cardMergeMessage({ title, cardId, branch, baseRef }) {
  let safeBranch = PROHIBITED_MESSAGE_WORD.test(String(branch)) ? `agent-portal/${cardAlias(cardId)}` : branch;
  let safeBase = PROHIBITED_MESSAGE_WORD.test(String(baseRef))
    ? `ref-${createHash('sha256').update(String(baseRef)).digest('hex').slice(0, 20)}` : baseRef;
  let subject = `chore: merge ${safeBranch}`;
  let trailers = [`Card: ${cardAlias(cardId)}`];
  let into = safeBase ? ` into ${safeBase}` : '';
  // A long base ref moves to the body so the subject never cuts a branch name in half.
  if ((subject + into).length <= COMMIT_SUBJECT_MAX) subject += into;
  else if (safeBase) trailers.unshift(`Base: ${safeBase}`);
  let summary = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (!summary || PROHIBITED_MESSAGE_WORD.test(summary)) summary = `card ${cardAlias(cardId)}`;
  return `${subject}\n\n${summary}\n\n${trailers.join('\n')}\n`;
}

/**
 * A submodule's pin is not staged at review: the pin moves when its content is committed. The expected file set
 * therefore adds those submodule paths, and a pin-only review has no staged stat of its own.
 * @param {string} statText
 * @param {string[]} stagedNames
 * @param {string[]} paths
 * @param {string[]} pinPaths submodule paths whose pin moves at commit
 * @returns {{ ok: boolean, detail: string }}
 */
function stagedStatCheck(statText, stagedNames, paths, pinPaths) {
  let names = [...new Set([...stagedNames, ...pinPaths])];
  let matches = sameFileSet(names, paths) && (Boolean(statText) || pinPaths.length > 0);
  return {
    ok: matches,
    detail: matches ? statText : `staged files ${names.join(', ') || 'none'} differ from the manifest ${paths.join(', ')}`,
  };
}

async function readStagedManifest(worktreePath, paths, isShared) {
  let scratch = await withScratchIndex(worktreePath, async env => {
    let staged = await stageManifest(worktreePath, paths, env);
    if (!staged.ok) return { staged };
    let recorded = await gitlinksOf(worktreePath, paths, env);
    let stat = await plainGit(['diff', '--cached', '--no-renames', '--stat', '--ignore-submodules=none'], worktreePath, { timeout: 10_000, env });
    let stagedNames = await stagedPaths(worktreePath, env);
    return { staged, recorded, stat: stat.stdout.trim(), stagedNames };
  }, { fromHead: isShared });
  return scratch.ok ? scratch.value : { staged: { ok: false, reason: scratch.reason } };
}

/**
 * Review step: stages the manifest on a scratch index to read its exact tree; the real index is not changed. The returned approval
 * binds the review to the target branch, the card base, the staged tree, the file set and the audited
 * revision. Nothing to commit (a retry after a crash) is a benign result.
 * @param {{ worktreePath: string, repoRoot: string, targetBranch: string, manifest: string[], message: { subject: string, body?: string }, title?: string|null, audit?: object|null, revision?: string|null, reviewChecks?: Record<string, { ok: boolean, detail?: string }>, isShared?: boolean, assigned?: boolean }} input
 *   `isShared`: the copy belongs to several cards (shared-copy/shared-commit.js)
 * @returns {Promise<{ ok: boolean, committable?: boolean, revalidate?: boolean, reason?: string, paths?: string[], leftOutside?: string[], approval?: object }>}
 */
export async function reviewCardCommit({ worktreePath, repoRoot, targetBranch, manifest, message, title = null, audit = null, revision = null, reviewChecks = {}, isShared = false, assigned = false }) {
  let refusal = manifestRefusal(manifest);
  if (refusal) return { ok: false, revalidate: true, reason: refusal };
  let listed = manifest ?? [];
  let split = await splitSubmoduleManifest(worktreePath, listed);
  if (!split.ok) return { ok: false, committable: false, revalidate: true, reason: split.reason };
  let inspected = await inspectManifest(worktreePath, split.paths, { isShared, assigned });
  if (!inspected.ok) return { ok: false, reason: inspected.reason };
  if (inspected.unexpectedStaged.length) {
    return { ok: false, reason: `unexpected staged files: ${inspected.unexpectedStaged.join(', ')}` };
  }
  let paths = inspected.manifest.map(entry => entry.path);
  if (!paths.length) {
    if (!listed.length && inspected.leftOutside.length) {
      return { ok: false, revalidate: true, reason: `${NO_MANIFEST_REASON} (changed: ${inspected.leftOutside.join(', ')})` };
    }
    let namedUnchanged = Object.entries(split.named).flatMap(([link, files]) => files.map(file => `${link}/${file}`));
    if (namedUnchanged.length) {
      return { ok: false, revalidate: true, reason: `the manifest lists unchanged paths: ${namedUnchanged.join(', ')}` };
    }
    return { ok: true, committable: false, reason: 'nothing to commit', paths, leftOutside: inspected.leftOutside };
  }
  if (inspected.missing.length) {
    return { ok: false, revalidate: true, reason: `the manifest lists unchanged paths: ${inspected.missing.join(', ')}` };
  }
  let messageProblem = commitMessageRefusal(message, title);
  if (messageProblem) return { ok: false, reason: messageProblem };
  let auditProblem = auditRefusal(audit, revision);
  if (auditProblem) return { ok: false, revalidate: true, reason: `${auditProblem}; revalidate before commit` };
  // The commit of a shared copy lands on its branch, whatever a person has checked out in the main checkout.
  let target = isShared ? { ok: true } : await checkTargetBranch({ repoRoot, targetBranch });
  if (!target.ok) return { ok: false, reason: target.reason };
  let submodules = await reviewSubmodules(worktreePath, paths, split.named, repoRoot);
  if (!submodules.ok) return { ok: false, committable: false, revalidate: true, reason: submodules.reason };
  let baseRes = await plainGit(['rev-parse', 'HEAD'], worktreePath, { timeout: 5000 });
  let read = await readStagedManifest(worktreePath, paths, isShared || assigned);
  if (!read.staged.ok) return { ok: false, committable: false, revalidate: read.staged.revalidate, reason: read.staged.reason };
  let { staged, recorded, stat, stagedNames } = read;
  if (!recorded.ok) return { ok: false, committable: false, revalidate: true, reason: recorded.reason };
  let unreviewed = recorded.paths.filter(link => !submodules.links.includes(link));
  if (unreviewed.length) {
    return {
      ok: false,
      committable: false,
      revalidate: true,
      reason: `${unreviewed.join(', ')} is a git repository the parent does not record as a submodule; add it with git submodule add first`,
    };
  }
  let checks = {
    ...reviewChecks,
    stagedStat: stagedStatCheck(stat, stagedNames.ok ? stagedNames.paths : [], paths, submodules.submodules.map(sub => sub.path)),
  };
  let failing = Object.entries(checks).find(([, check]) => check?.ok !== true);
  if (failing) {
    return { ok: false, committable: false, revalidate: true, reason: `${failing[0]} check failed: ${failing[1]?.detail ?? 'no detail'}` };
  }
  return {
    ok: true,
    committable: true,
    paths,
    leftOutside: inspected.leftOutside,
    submodules: submodules.submodules,
    pinMoves: submodules.pinMoves,
    warnings: submodules.warnings,
    approval: {
      targetBranch,
      baseSha: baseRes.stdout.trim(),
      stagedTree: staged.tree,
      paths,
      message: { subject: message.subject.trim(), body: String(message.body ?? '').trim() },
      artifactRevision: revision,
      checks,
      ...(submodules.submodules.length ? { submodules: submodules.submodules } : {}),
    },
  };
}

function approvalDrift(approval, { baseSha, pinsOnly, paths }) {
  if (approval.baseSha !== baseSha) return `the card base moved from ${approval.baseSha} to ${baseSha}`;
  if (!pinsOnly) return 'the staged content changed after the approval';
  if (!sameFileSet(approval.paths ?? [], paths)) return 'the staged file set changed after the approval';
  return null;
}

/**
 * Publish-tail check of the approval stored by the /commit review. It never mints an approval: a missing or
 * stale approval is refused for a new review. A retry after the approved commit landed (HEAD is the commit
 * the approval recorded) needs no new review.
 * @param {{ worktreePath: string, approval?: object|null, manifest?: unknown, audit?: object|null, revision?: string|null }} input
 * @returns {Promise<string|null>} why the publish must stop for revalidation, or null
 */
export async function verifyStoredCommitApproval({ worktreePath, approval = null, manifest = null, audit = null, revision = null }) {
  if (approval?.committedSha) {
    let head = await plainGit(['rev-parse', 'HEAD'], worktreePath, { timeout: 5000 });
    if (head.ok && head.stdout.trim() === approval.committedSha) return null;
  }
  if (!approval) {
    let changed = await changedPaths(worktreePath);
    if (!changed.ok) return `git status failed: ${changed.detail}`;
    return changed.entries.length ? `${NO_APPROVAL_REASON}; revalidate before commit` : null;
  }
  if (!Array.isArray(manifest) || !sameFileSet(manifest, approval.paths ?? [])) {
    return 'the reviewed manifest changed after the approval; revalidate before commit';
  }
  if (approval.artifactRevision !== revision) {
    return `the artifacts changed after the approval (${approval.artifactRevision ?? 'unknown'} -> ${revision}); revalidate before commit`;
  }
  let auditProblem = auditRefusal(audit, revision);
  return auditProblem ? `${auditProblem}; revalidate before commit` : null;
}

async function commitParentPins({ worktreePath, paths, approval, commitMessage, submoduleCommits, branch }) {
  let pinned = await stageManifest(worktreePath, paths);
  if (!pinned.ok) return { ok: false, committed: false, revalidate: pinned.revalidate, reason: pinned.reason };
  let pinPaths = (approval.submodules ?? []).map(sub => sub.path);
  let pinsOnly = await treeDiffersOnlyAtPins(worktreePath, approval.stagedTree, pinned.tree, pinPaths);
  if (!pinsOnly) {
    return {
      ok: false, committed: false, revalidate: true,
      reason: pinPaths.length
        ? 'the parent tree differs from the approval beyond the submodule pins; revalidate before commit'
        : 'the staged content changed after the approval; revalidate before commit',
    };
  }
  let commit = await commitStaged(worktreePath, { message: commitMessage, tree: pinned.tree, branch });
  if (!commit.ok) {
    let partial = submoduleCommits.length ? ` (submodule commits already landed: ${submoduleCommits.map(c => `${c.path}@${c.sha}`).join(', ')})` : '';
    return { ...commit, reason: `${commit.reason}${partial}` };
  }
  return { ok: true, committed: true };
}

/**
 * Commit step: commits exactly the approved manifest, or refuses with the reason. A refusal that needs a
 * new review sets `revalidate`. A worktree with nothing to commit (a retry after a crash) is a no-op.
 * @param {{ worktreePath: string, repoRoot: string, baseRef: string, approval?: object|null, cardId: string, title?: string|null }} input
 * @returns {Promise<{ ok: boolean, committed: boolean, reason?: string, revalidate?: boolean, sha?: string|null, paths?: string[], leftOutside?: string[], checks?: object }>}
 */
export async function commitCardManifest({ worktreePath, repoRoot, baseRef, approval = null, cardId, title }) {
  let inspected = await inspectManifest(worktreePath, approval?.paths ?? []);
  if (!inspected.ok) return { ok: false, committed: false, reason: inspected.reason };
  if (inspected.unexpectedStaged.length) {
    return {
      ok: false, committed: false, revalidate: true,
      reason: `unexpected staged files, stop and revalidate: ${inspected.unexpectedStaged.join(', ')}`,
    };
  }
  let entries = inspected.manifest;
  let paths = entries.map(entry => entry.path);
  if (!paths.length) {
    if (!approval && inspected.leftOutside.length) {
      return { ok: false, committed: false, revalidate: true, reason: `${NO_MANIFEST_REASON} (changed: ${inspected.leftOutside.join(', ')})` };
    }
    let head = await plainGit(['rev-parse', 'HEAD'], worktreePath, { timeout: 5000 });
    return {
      ok: true, committed: false, sha: head.stdout.trim() || null, paths: [],
      leftOutside: inspected.leftOutside, reason: 'nothing to commit',
    };
  }
  if (!approval) return { ok: false, committed: false, revalidate: true, reason: 'no commit approval recorded; review the change first' };
  let missing = missingCommitChecks(approval);
  if (missing.length) {
    return { ok: false, committed: false, revalidate: true, reason: `required /commit checks missing: ${missing.join(', ')}` };
  }
  if (approval.targetBranch !== baseRef) {
    return {
      ok: false, committed: false,
      reason: `the approval targets ${approval.targetBranch} but the card was cut from ${baseRef}`,
    };
  }
  let messageProblem = commitMessageRefusal(approval.message, title);
  if (messageProblem) return { ok: false, committed: false, revalidate: true, reason: messageProblem };
  let target = await checkTargetBranch({ repoRoot, targetBranch: approval.targetBranch });
  if (!target.ok) return { ok: false, committed: false, reason: target.reason };
  let scratch = await scratchTreeOf(worktreePath, paths);
  if (!scratch.ok) return { ok: false, committed: false, revalidate: scratch.revalidate, reason: scratch.reason };
  let head = await plainGit(['rev-parse', 'HEAD'], worktreePath, { timeout: 5000 });
  let pinsOnly = await treeDiffersOnlyAtPins(worktreePath, approval.stagedTree, scratch.tree, (approval.submodules ?? []).map(sub => sub.path));
  let drift = approvalDrift(approval, { baseSha: head.stdout.trim(), pinsOnly, paths });
  if (drift) {
    return { ok: false, committed: false, revalidate: true, reason: `${drift}; revalidate before commit` };
  }
  let commitMessage = reviewedCommitMessage(approval, cardId);
  let submoduleCommits = [];
  let card = await plainGit(['symbolic-ref', '--short', 'HEAD'], worktreePath, { timeout: 5000 });
  if (!card.ok) return { ok: false, committed: false, reason: `cannot read the card branch: ${(card.stderr || '').trim()}` };
  let branch = card.stdout.trim();
  if (approval.submodules?.length) {
    let landed = await commitSubmodules({
      worktreePath, submodules: approval.submodules, message: commitMessage, branch,
    });
    submoduleCommits = landed.commits;
    if (!landed.ok) {
      return { ok: false, committed: false, revalidate: landed.revalidate, reason: landed.reason, submodules: submoduleCommits };
    }
  }
  let parent = await withIndexRollback(worktreePath, () => commitParentPins({ worktreePath, paths, approval, commitMessage, submoduleCommits, branch }));
  if (!parent.ok) {
    return { ok: false, committed: false, revalidate: parent.revalidate, reason: parent.reason, submodules: submoduleCommits };
  }
  let committedHead = await plainGit(['rev-parse', 'HEAD'], worktreePath, { timeout: 5000 });
  return {
    ok: true, committed: true, sha: committedHead.stdout.trim() || null,
    paths, leftOutside: inspected.leftOutside, checks: approval.checks, submodules: submoduleCommits,
  };
}
