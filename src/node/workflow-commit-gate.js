import { createHash } from 'node:crypto';
import { checkPassed, textArray } from '../iso/workflow-board.js';
import { git } from './git-command.js';
import { isCommitForbiddenPath } from './workflow-commit-policy.js';
import { excludeLocalArtifacts } from './workflow-worktree-excludes.js';

// The /commit gate for card worktrees. A card commit stages only the reviewed manifest: an explicit allowlist
// of paths recorded on the card, never a sweep of every changed path. Anything else stays in the worktree
// and is reported as left outside. The gate refuses forbidden paths (private evidence, secrets, scratch),
// a target-branch mismatch, a missing review check, an approval that does not match the audited revision,
// and a staged tree, base or file set that drifted from the approval. A refused commit leaves the index as
// it found it.

export const REQUIRED_COMMIT_CHECKS = ['stagedStat', 'artifacts'];

const COMMIT_SUBJECT_MAX = 72;

function changeKind(code) {
  if (code.includes('?') || code.includes('A')) return 'added';
  if (code.includes('D')) return 'removed';
  return 'modified';
}

/**
 * The changed paths of a worktree (untracked files listed one by one, a rename lists both paths).
 * @param {string} worktreePath
 * @returns {Promise<{ ok: boolean, entries: { path: string, kind: string }[], detail?: string }>}
 */
export async function changedPaths(worktreePath) {
  let status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], worktreePath, { timeout: 10_000 });
  if (!status.ok) return { ok: false, entries: [], detail: (status.stderr || '').trim() };
  let records = status.stdout.split('\0');
  let entries = new Map();
  for (let index = 0; index < records.length; index += 1) {
    let record = records[index];
    if (record.length < 4) continue;
    entries.set(record.slice(3), { path: record.slice(3), kind: changeKind(record.slice(0, 2)) });
    if ('RC'.includes(record[0])) {
      index += 1;
      if (records[index]) entries.set(records[index], { path: records[index], kind: 'modified' });
    }
  }
  return { ok: true, entries: [...entries.values()] };
}

/**
 * Splits the changed paths by the reviewed manifest. A listed path that has no change is `missing`.
 * @param {{ path: string, kind: string }[]} entries
 * @param {string[]} manifest
 * @returns {{ manifest: { path: string, kind: string }[], leftOutside: string[], missing: string[] }}
 */
export function splitChangedPaths(entries, manifest) {
  let listed = new Set(manifest);
  let changed = new Set(entries.map(entry => entry.path));
  return {
    manifest: entries.filter(entry => listed.has(entry.path)),
    leftOutside: entries.filter(entry => !listed.has(entry.path)).map(entry => entry.path),
    missing: manifest.filter(file => !changed.has(file)),
  };
}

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

async function stagedPaths(worktreePath) {
  let res = await git(['diff', '--cached', '--no-renames', '--name-only', '-z'], worktreePath, { timeout: 10_000 });
  if (!res.ok) return { ok: false, detail: (res.stderr || '').trim() };
  return { ok: true, paths: res.stdout.split('\0').filter(Boolean) };
}

async function inspectManifest(worktreePath, manifest) {
  await excludeLocalArtifacts(worktreePath);
  let changed = await changedPaths(worktreePath);
  if (!changed.ok) return { ok: false, reason: `git status failed: ${changed.detail}` };
  let split = splitChangedPaths(changed.entries, manifest);
  let staged = await stagedPaths(worktreePath);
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

async function stageManifest(worktreePath, paths) {
  let add = await git(['add', '--', ...paths], worktreePath);
  if (!add.ok) return { ok: false, reason: `git add failed: ${(add.stderr || '').trim()}` };
  let tree = await git(['write-tree'], worktreePath, { timeout: 10_000 });
  if (!tree.ok) return { ok: false, reason: `git write-tree failed: ${(tree.stderr || '').trim()}` };
  return { ok: true, tree: tree.stdout.trim() };
}

async function unstageManifest(worktreePath, paths) {
  if (paths.length) await git(['reset', '-q', '--', ...paths], worktreePath, { timeout: 10_000 });
}

/**
 * @param {{ targetBranch?: string|null, repoRoot: string }} input
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function checkTargetBranch({ repoRoot, targetBranch }) {
  if (!targetBranch) return { ok: false, reason: 'no target branch recorded for the card' };
  let current = await git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { timeout: 5000 });
  if (!current.ok) return { ok: false, reason: `cannot read the checked-out branch: ${(current.stderr || '').trim()}` };
  let name = current.stdout.trim();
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
  if (!audit || audit.status !== 'approved') return 'no approved independent audit of this card';
  if (!revision) return 'the card worktree revision cannot be read';
  if (revision !== audit.artifactRevision) {
    return `the artifacts changed after the audit (${audit.artifactRevision ?? 'unknown'} -> ${revision})`;
  }
  return null;
}

/**
 * The audit the /commit gate reads for a card: the newest approved independent audit (the owner's request_audit or
 * the board's own PASS) that covers the given revision. Without an approved one for that revision, the owner's
 * audit or the board PASS is returned so the gate can say why it refuses.
 * @param {{ metadata?: object }} card
 * @param {Record<string, unknown>|null|undefined} checks the card's checks record
 * @param {string|null} [revision] the card worktree revision the commit would ship
 * @returns {{ status: string, artifactRevision?: string|null, signedBy?: string, source?: string, at?: number|null }|null}
 */
export function commitAuditOf(card, checks, revision = null) {
  let owner = card?.metadata?.independentAudit ?? null;
  let board = boardPassOf(card, checks);
  let approved = [owner, board].filter(audit => audit?.status === 'approved');
  let forRevision = approved.filter(audit => revision === null || audit.artifactRevision === revision);
  if (!forRevision.length) return owner ?? board;
  return forRevision.reduce((newest, audit) => (auditTime(audit) > auditTime(newest) ? audit : newest));
}

function auditTime(audit) {
  return Number(audit.completedAt ?? audit.at ?? 0);
}

/**
 * The board's own audit PASS counts only when a reviewer other than every implementer signed it and it recorded
 * the worktree revision it passed; a daemon self-sign never counts.
 * @param {{ metadata?: object }} card
 * @param {Record<string, unknown>|null|undefined} checks the card's checks record
 * @returns {{ status: string, artifactRevision: string|null, signedBy: string, source: string, at: number|null }|null}
 */
function boardPassOf(card, checks) {
  let entry = checks?.audit;
  if (!checkPassed(entry) || typeof entry !== 'object') return null;
  let auditor = typeof entry.signedBy === 'string' ? entry.signedBy : null;
  if (!auditor || auditor === 'daemon') return null;
  let implementers = [
    ...textArray(card?.metadata?.executedBy),
    ...textArray(card?.metadata?.executedByAgents),
    ...textArray(card?.metadata?.implementedByAgents),
  ];
  if (implementers.includes(auditor)) return null;
  return {
    status: 'approved',
    artifactRevision: typeof entry.artifactRevision === 'string' ? entry.artifactRevision : null,
    signedBy: auditor,
    source: 'board',
    at: typeof entry.at === 'number' ? entry.at : null,
  };
}

/**
 * @param {unknown} approval
 * @returns {string[]} required check names without a passing result
 */
export function missingCommitChecks(approval) {
  let checks = approval && typeof approval === 'object' ? approval.checks ?? {} : {};
  return REQUIRED_COMMIT_CHECKS.filter(name => checks[name]?.ok !== true);
}

function sameFileSet(left, right) {
  let sortedLeft = [...left].sort();
  let sortedRight = [...right].sort();
  return sortedLeft.length === sortedRight.length && sortedLeft.every((file, index) => file === sortedRight[index]);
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

function stagedStatCheck(statText, stagedNames, paths) {
  let matches = Boolean(statText) && sameFileSet(stagedNames, paths);
  return {
    ok: matches,
    detail: matches ? statText : `staged files ${stagedNames.join(', ') || 'none'} differ from the manifest ${paths.join(', ')}`,
  };
}

/**
 * Review step: stages the manifest only to read its exact tree, then unstages it. The returned approval
 * binds the review to the target branch, the card base, the staged tree, the file set and the audited
 * revision. Nothing to commit (a retry after a crash) is a benign result.
 * @param {{ worktreePath: string, repoRoot: string, targetBranch: string, manifest: string[], message: { subject: string, body?: string }, title?: string|null, audit?: object|null, revision?: string|null, reviewChecks?: Record<string, { ok: boolean, detail?: string }> }} input
 * @returns {Promise<{ ok: boolean, committable?: boolean, revalidate?: boolean, reason?: string, paths?: string[], leftOutside?: string[], approval?: object }>}
 */
export async function reviewCardCommit({ worktreePath, repoRoot, targetBranch, manifest, message, title = null, audit = null, revision = null, reviewChecks = {} }) {
  let refusal = manifestRefusal(manifest);
  if (refusal) return { ok: false, revalidate: true, reason: refusal };
  let listed = manifest ?? [];
  let inspected = await inspectManifest(worktreePath, listed);
  if (!inspected.ok) return { ok: false, reason: inspected.reason };
  if (inspected.unexpectedStaged.length) {
    return { ok: false, reason: `unexpected staged files: ${inspected.unexpectedStaged.join(', ')}` };
  }
  let paths = inspected.manifest.map(entry => entry.path);
  if (!paths.length) {
    if (!listed.length && inspected.leftOutside.length) {
      return { ok: false, revalidate: true, reason: `${NO_MANIFEST_REASON} (changed: ${inspected.leftOutside.join(', ')})` };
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
  let target = await checkTargetBranch({ repoRoot, targetBranch });
  if (!target.ok) return { ok: false, reason: target.reason };
  let baseRes = await git(['rev-parse', 'HEAD'], worktreePath, { timeout: 5000 });
  let staged = await stageManifest(worktreePath, paths);
  if (!staged.ok) {
    await unstageManifest(worktreePath, paths);
    return { ok: false, reason: staged.reason };
  }
  let stat = await git(['diff', '--cached', '--no-renames', '--stat'], worktreePath, { timeout: 10_000 });
  let stagedNames = await stagedPaths(worktreePath);
  await unstageManifest(worktreePath, paths);
  return {
    ok: true,
    committable: true,
    paths,
    leftOutside: inspected.leftOutside,
    approval: {
      targetBranch,
      baseSha: baseRes.stdout.trim(),
      stagedTree: staged.tree,
      paths,
      message: { subject: message.subject.trim(), body: String(message.body ?? '').trim() },
      artifactRevision: revision,
      checks: {
        ...reviewChecks,
        stagedStat: stagedStatCheck(stat.stdout.trim(), stagedNames.ok ? stagedNames.paths : [], paths),
      },
    },
  };
}

function approvalDrift(approval, { baseSha, tree, paths }) {
  if (approval.baseSha !== baseSha) return `the card base moved from ${approval.baseSha} to ${baseSha}`;
  if (approval.stagedTree !== tree) return 'the staged content changed after the approval';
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
    let head = await git(['rev-parse', 'HEAD'], worktreePath, { timeout: 5000 });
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
    let head = await git(['rev-parse', 'HEAD'], worktreePath, { timeout: 5000 });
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
  let staged = await stageManifest(worktreePath, paths);
  if (!staged.ok) {
    await unstageManifest(worktreePath, paths);
    return { ok: false, committed: false, reason: staged.reason };
  }
  let head = await git(['rev-parse', 'HEAD'], worktreePath, { timeout: 5000 });
  let drift = approvalDrift(approval, { baseSha: head.stdout.trim(), tree: staged.tree, paths });
  if (drift) {
    await unstageManifest(worktreePath, paths);
    return { ok: false, committed: false, revalidate: true, reason: `${drift}; revalidate before commit` };
  }
  let commit = await git(['commit', '-m', reviewedCommitMessage(approval, cardId)], worktreePath);
  if (!commit.ok) {
    await unstageManifest(worktreePath, paths);
    return { ok: false, committed: false, reason: `git commit failed: ${(commit.stderr || commit.stdout || '').trim()}` };
  }
  let committedHead = await git(['rev-parse', 'HEAD'], worktreePath, { timeout: 5000 });
  return {
    ok: true, committed: true, sha: committedHead.stdout.trim() || null,
    paths, leftOutside: inspected.leftOutside, checks: approval.checks,
  };
}
