import fs from 'node:fs/promises';
import path from 'node:path';

import { digestTree } from './digest.js';
import { inspectCopy } from './inventory.js';
import { resolveManagedLayout } from './layout.js';
import { decideCleanup } from './protection.js';

const BUCKET_OF_KIND = { worktree: 'worktrees', preview: 'previews', artifact: 'artifacts', cache: 'cache' };

async function realpathOrNull(target) {
  return fs.realpath(target).catch(() => null);
}

// A registered path is inside its bucket only if both the path and every link on the way resolve there.
async function readPlacement(entry, layout) {
  let bucket = layout[BUCKET_OF_KIND[entry.kind]];
  let lexical = path.resolve(entry.path);
  let managed = Boolean(bucket) && lexical.startsWith(bucket + path.sep);
  let stat = await fs.lstat(lexical).catch(() => null);
  let real = stat ? await realpathOrNull(lexical) : null;
  let realBucket = bucket ? await realpathOrNull(bucket) : null;
  let escapes = Boolean(stat) && (stat.isSymbolicLink() || !real || !realBucket || !real.startsWith(realBucket + path.sep));
  return { managed, exists: Boolean(stat), symlinkEscape: managed && escapes };
}

async function measureContent(entry, placement) {
  if (!placement.exists || placement.symlinkEscape) return { bytes: null, git: null, uncertainty: [] };
  if (entry.kind === 'worktree') {
    let git = await inspectCopy({ repoRoot: entry.repoRoot, worktreePath: entry.path, baseRef: entry.baseRef });
    return { bytes: git.bytes, git, uncertainty: [...git.uncertainty] };
  }
  let bytes = (await digestTree(entry.path).catch(() => null))?.bytes ?? null;
  return { bytes, git: null, uncertainty: bytes === null ? ['size_unavailable'] : [] };
}

function contentUnknown(git) {
  if (!git) return false;
  return git.uncertainty.includes('status_unavailable') || git.uniqueCommits === null;
}

function buildCandidate(entry, placement, git, all, deps) {
  let holderPids = deps.getActiveLeases()
    .filter(lease => lease.taskId === entry.taskId)
    .map(lease => lease.holder?.pid);
  let dependents = all.filter(other => other.id !== entry.id && !other.quarantine
    && (other.dependsOn || []).includes(entry.id)).length;
  return {
    kind: entry.kind,
    registered: true,
    managed: placement.managed,
    symlinkEscape: placement.symlinkEscape,
    isOriginal: Boolean(entry.isOriginal),
    sharedCache: Boolean(entry.sharedCache),
    pinned: Boolean(entry.pinned),
    leaseActive: holderPids.length > 0,
    processActive: holderPids.some(pid => pid && deps.isProcessAlive(pid)),
    dependents,
    ownerId: entry.ownerId || null,
    expectedOwnerId: deps.ownerId,
    cardStatus: entry.cardId ? deps.getCardStatus(entry.cardId) : null,
    reproducibleReadyForReview: Boolean(entry.reproducibleReadyForReview),
    durableOutcomeVerified: false,
    contentUnknown: contentUnknown(git),
    dirty: Boolean(git && (git.dirtyEntries || git.untrackedEntries)),
    uniqueUnmergedCommits: git?.uniqueCommits ?? 0,
  };
}

async function measureQuarantined(entry, deps) {
  return {
    candidate: { cardStatus: entry.cardId ? deps.getCardStatus(entry.cardId) : null, dependents: 0 },
    bytes: entry.quarantine.bytes ?? null,
    git: null,
    uncertainty: [],
  };
}

/**
 * Reads the live facts of a registered entry: placement, size, git state, leases, processes, dependents and
 * the card's status. Nothing here changes anything.
 *
 * @param {object} entry
 * @param {object[]} all - every live entry, for the dependents count
 * @param {{ getCardStatus: (cardId: string) => string | null, getActiveLeases: () => object[], isProcessAlive: (pid: number) => boolean, verifyDurableOutcome: (entry: object) => Promise<boolean> | boolean, ownerId: string }} deps
 * @returns {Promise<{ candidate: object, placement?: object, bytes: number | null, git: object | null, uncertainty: string[] }>}
 */
export async function measureEntry(entry, all, deps) {
  if (entry.quarantine) return measureQuarantined(entry, deps);
  let placement = await readPlacement(entry, resolveManagedLayout(entry.projectsRoot));
  let content = await measureContent(entry, placement);
  let uncertainty = [...content.uncertainty];
  if (!placement.exists) uncertainty.push('path_missing');
  let candidate = buildCandidate(entry, placement, content.git, all, deps);
  if (candidate.cardStatus === 'done') candidate.durableOutcomeVerified = Boolean(await deps.verifyDurableOutcome(entry));
  return { candidate, placement, bytes: content.bytes, git: content.git, uncertainty };
}

/**
 * @param {object[]} items - listing rows from describeEntry
 * @param {{ diskLimitBytes: number }} settings
 * @returns {{ usedBytes: number, reclaimableBytes: number, diskLimitBytes: number, overLimit: boolean }}
 */
export function summarizeUsage(items, settings) {
  let usedBytes = items.reduce((sum, item) => sum + (item.bytes ?? 0), 0);
  return {
    usedBytes,
    reclaimableBytes: items.reduce((sum, item) => sum + item.reclaimableBytes, 0),
    diskLimitBytes: settings.diskLimitBytes,
    overLimit: settings.diskLimitBytes > 0 && usedBytes > settings.diskLimitBytes,
  };
}

/**
 * The listing row of one entry: its facts and the protection verdict the server would act on.
 *
 * @param {object} entry
 * @param {object[]} all
 * @param {Parameters<typeof measureEntry>[2]} deps
 * @returns {Promise<object>} the listing row: identity, git facts, protection decision, reclaimable bytes and uncertainty
 */
export async function describeEntry(entry, all, deps) {
  let measured = await measureEntry(entry, all, deps);
  let decision = entry.quarantine
    ? { decision: 'quarantined', reason: null }
    : decideCleanup(measured.candidate);
  return {
    id: entry.id,
    kind: entry.kind,
    path: entry.path,
    projectId: entry.projectId,
    taskId: entry.taskId,
    agentId: entry.agentId,
    host: entry.host,
    owner: entry.ownerId,
    branch: measured.git?.branch ?? null,
    status: measured.candidate.cardStatus,
    pinned: Boolean(entry.pinned),
    bytes: measured.bytes,
    uniqueCommits: measured.git?.uniqueCommits ?? null,
    dirtyEntries: measured.git?.dirtyEntries ?? null,
    untrackedEntries: measured.git?.untrackedEntries ?? null,
    ignoredEntries: measured.git?.ignoredEntries ?? null,
    dependents: measured.candidate.dependents,
    decision: decision.decision,
    reason: decision.reason,
    reclaimableBytes: decision.decision === 'quarantine' ? measured.bytes ?? 0 : 0,
    quarantine: entry.quarantine,
    uncertainty: measured.uncertainty,
  };
}
