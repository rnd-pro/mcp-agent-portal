import { describeEntry, summarizeUsage } from './measure.js';
import { assertIdentifier, resolveManagedLayout } from './layout.js';
import { findStrandedTrash } from './recovery.js';
import { purgeQuarantined, quarantinePath, restoreQuarantined } from './quarantine.js';
import { retentionMs } from './settings.js';
import { createManagedWorktree } from './worktree.js';

function validateEntry(entry) {
  resolveManagedLayout(entry.projectsRoot);
  assertIdentifier(entry.projectId);
  assertIdentifier(entry.taskId);
  if (entry.kind === 'worktree' && !entry.repoRoot) {
    throw new Error(`Worktree "${entry.id}" needs repoRoot: the repository that owns it, read for status and publication`);
  }
  return entry;
}

/**
 * Lifecycle of registered disposable environments: inventory, protection decision, quarantine, restore
 * and purge. Every action re-evaluates the entry from the live filesystem, the lease registry and the card
 * status immediately before acting; a stale listing is never trusted.
 *
 * @param {{
 *   registry: ReturnType<import('./registry.js').createRegistry>,
 *   getSettings: () => import('./settings.js').DEFAULT_LIFECYCLE_SETTINGS,
 *   getCardStatus: (cardId: string) => string | null,
 *   getActiveLeases: () => { taskId: string | null, holder: { pid: number } | null }[],
 *   isProcessAlive: (pid: number) => boolean,
 *   verifyDurableOutcome: (entry: object) => Promise<boolean> | boolean,
 *   ownerId: string,
 *   getConversationTotals?: () => Promise<{ count: number, bytes: number, packedBytes: number }>,
 *   getConversationRemovals?: () => Promise<{ removed: number, packedBytes: number, kept: Record<string, number>, keptUnknown: number, damagedEvents: number }>,
 *   now?: () => number
 * }} deps
 */
export function createWorkspaceLifecycle(deps) {
  let { registry, getSettings, now = Date.now } = deps;
  let listLive = () => registry.list().filter(entry => !entry.purgedAt);
  let layoutFor = entry => resolveManagedLayout(entry.projectsRoot);

  function register(entry) {
    return registry.upsert({ registeredAt: now(), ...validateEntry(entry) });
  }

  async function createWorktree({ repoRoot, projectsRoot, projectId, taskId, branch, baseRef, cardId = null, agentId = null, host = null }) {
    let created = await createManagedWorktree({ repoRoot, projectsRoot, projectId, taskId, branch, baseRef });
    return register({
      id: `worktree-${projectId}-${taskId}`,
      kind: 'worktree',
      path: created.path,
      projectsRoot,
      repoRoot,
      projectId,
      taskId,
      cardId,
      agentId,
      host,
      ownerId: deps.ownerId,
      baseRef,
      pinned: false,
      reproducibleReadyForReview: false,
      sharedCache: false,
      isOriginal: false,
    });
  }

  async function inventory() {
    let all = listLive();
    let items = [];
    for (let entry of all) items.push(await describeEntry(entry, all, deps));
    let conversations = await deps.getConversationTotals?.();
    return {
      items,
      usage: {
        ...summarizeUsage(items, getSettings()),
        ...(conversations ? { conversations } : {}),
      },
    };
  }

  async function quarantine(id) {
    let entry = registry.get(id);
    if (!entry) return { ok: false, error: `Unknown workspace "${id}"` };
    let described = await describeEntry(entry, listLive(), deps);
    if (described.decision !== 'quarantine') {
      return { ok: false, error: `Kept: ${described.reason ?? described.decision}`, reason: described.reason };
    }
    let result = await quarantinePath({
      source: entry.path,
      layout: layoutFor(entry),
      entryId: `${entry.id}-${now()}`,
      now: now(),
      retentionMs: retentionMs(getSettings()),
    });
    if (!result.ok) return result;
    registry.update(id, {
      quarantine: {
        trashPath: result.entry.trashPath,
        retainUntil: result.entry.retainUntil,
        quarantinedAt: result.entry.quarantinedAt,
        bytes: result.entry.bytes,
      },
    });
    return { ok: true, entry: result.entry };
  }

  async function restore(id) {
    let entry = registry.get(id);
    if (!entry?.quarantine) return { ok: false, error: `Workspace "${id}" is not quarantined` };
    let result = await restoreQuarantined({ entry: entry.quarantine });
    if (result.ok) registry.update(id, { quarantine: null });
    return result;
  }

  async function purgeExpired() {
    let purged = [];
    let failed = [];
    for (let entry of listLive().filter(item => item.quarantine)) {
      if (now() < entry.quarantine.retainUntil) continue;
      let result = await purgeQuarantined({ entry: entry.quarantine, now: now() });
      if (result.ok) {
        registry.update(entry.id, { quarantine: null, purgedAt: now() });
        purged.push(entry.id);
      } else {
        failed.push({ id: entry.id, error: result.error });
      }
    }
    return { purged, failed };
  }

  // Startup after interruption, task completion and the periodic timer all run this one pass. A step that
  // was interrupted halfway (trash entry written, registry not updated) is closed here, not repeated.
  async function reconcile() {
    let recovered = [];
    for (let entry of listLive()) {
      if (entry.quarantine) continue;
      let stranded = await findStrandedTrash(entry, layoutFor(entry).trash);
      if (stranded) {
        registry.update(entry.id, { quarantine: stranded });
        recovered.push(entry.id);
      }
    }
    let quarantined = [];
    let kept = [];
    for (let entry of listLive().filter(item => !item.quarantine)) {
      let result = await quarantine(entry.id);
      if (result.ok) quarantined.push(entry.id);
      else kept.push({ id: entry.id, reason: result.reason ?? result.error });
    }
    return { recovered, quarantined, kept, ...(await purgeExpired()) };
  }

  // What reconcile would do right now, changing nothing.
  async function dryRun() {
    let { items } = await inventory();
    let conversations = await deps.getConversationRemovals?.();
    return {
      wouldQuarantine: items.filter(item => item.decision === 'quarantine').map(item => item.id),
      wouldKeep: items.filter(item => item.decision === 'keep').map(item => ({ id: item.id, reason: item.reason })),
      wouldPurge: items.filter(item => item.quarantine && now() >= item.quarantine.retainUntil).map(item => item.id),
      ...(conversations ? {
        conversations: {
          wouldRemove: conversations.removed,
          packedBytes: conversations.packedBytes,
          wouldKeep: conversations.kept,
          wouldKeepUnknown: conversations.keptUnknown,
          damagedEvents: conversations.damagedEvents,
        },
      } : {}),
    };
  }

  return {
    inventory,
    dryRun,
    quarantine,
    restore,
    purgeExpired,
    reconcile,
    pin: (id, pinned) => registry.update(id, { pinned: Boolean(pinned) }),
    register,
    createWorktree,
  };
}
