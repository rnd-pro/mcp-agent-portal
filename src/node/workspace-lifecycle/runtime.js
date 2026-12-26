import crypto from 'node:crypto';
import path from 'node:path';

import { OperationLedger } from '../../../packages/agent-pool-mcp/src/operations/operation-ledger.js';
import { ACTIVE_STATES } from '../../../packages/agent-pool-mcp/src/operations/lease-scheduler.js';
import { processExists } from '../../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { conversationFolders, conversationTotals } from '../../../packages/agent-pool-mcp/src/runner/conversation-archive.js';
import { portalStatePath } from '../ops/portal-paths.js';
import { getStateGraph } from '../state-graph.js';
import { createRowEndCheck } from '../tracker-queue/row-end.js';
import { createClockCheck, removeOldConversations } from './conversation-expiry.js';
import { archiveFinishedConversations } from './conversations.js';
import { isPublicationInBase } from './durable-outcome.js';
import { prepareManagedLayout } from './managed-folders.js';
import { createRegistry } from './registry.js';
import { createWorkspaceLifecycle } from './service.js';
import { allManagedRoots } from './exclusion.js';
import { archivesConversations, conversationArchiveHours, normalizeLifecycleSettings } from './settings.js';

const COMPLETION_DEBOUNCE_MS = 2000;

function removalOptions(stateGraph) {
  let settings = stateGraph.getSettings();
  return {
    stateGraph,
    hours: archivesConversations(settings) ? conversationArchiveHours(settings) : null,
    readRowEnd: createRowEndCheck(portalStatePath(['tracker-queue'])),
  };
}

/**
 * @param {{ stateGraph?: any, operations?: OperationLedger, registryPath?: string }} [options]
 * @returns {ReturnType<typeof createWorkspaceLifecycle>}
 */
export function createPortalWorkspaceLifecycle(options = {}) {
  let stateGraph = options.stateGraph ?? getStateGraph();
  let operations = options.operations ?? new OperationLedger();
  let ownerId = crypto.createHash('sha256')
    .update(path.resolve(stateGraph?.snapshotPath ?? ''))
    .digest('hex')
    .slice(0, 16);
  return createWorkspaceLifecycle({
    registry: createRegistry(options.registryPath ?? portalStatePath(['workspace-lifecycle', 'registry.json'])),
    getSettings: () => normalizeLifecycleSettings(stateGraph.getSettings().workspaceLifecycle),
    getCardStatus: cardId => stateGraph.get(`workflowCards/${cardId}`)?.columnId ?? null,
    getActiveLeases: () => Object.values(operations.read().operations)
      .filter(lease => ACTIVE_STATES.includes(lease.state)),
    isProcessAlive: processExists,
    verifyDurableOutcome: entry => isPublicationInBase({
      repoRoot: entry.repoRoot ?? null,
      publication: stateGraph.get(`workflowCards/${entry.cardId}`)?.metadata?.publication ?? null,
    }),
    getConversationTotals: () => conversationTotals(conversationFolders().archive),
    getConversationRemovals: () => removeOldConversations({
      ...removalOptions(stateGraph),
      isDryRun: true,
    }),
    ownerId,
  });
}

/**
 * Creates the managed layout of every configured root (and override root) before a reconcile pass acts on it.
 * With no roots configured this touches nothing. A root that cannot be used does not stop the others.
 *
 * @param {ReturnType<typeof normalizeLifecycleSettings>} settings
 * @returns {Promise<{ root: string, exclusion?: string, error?: string }[]>}
 */
export function prepareConfiguredRoots(settings) {
  return Promise.all(allManagedRoots(settings).map(async root => {
    try {
      let { exclusion } = await prepareManagedLayout(root);
      return { root, exclusion };
    } catch (error) {
      return { root, error: error.message };
    }
  }));
}

/**
 * Packs saved conversations where the setting allows it, then removes the packed ones that are old enough. Why packing stopped
 * early is reported once, not on every pass.
 *
 * @param {any} stateGraph
 * @param {Pick<import('./conversations.js').ArchiveOptions, 'refusal'> & {isClockEven?: () => boolean}} [options]
 * @returns {(signal: AbortSignal) => Promise<void>}
 */
export function createConversationArchiver(stateGraph, { isClockEven = createClockCheck(), ...options } = {}) {
  let reported = null;
  return async (signal) => {
    let isEven = isClockEven();
    if (!archivesConversations(stateGraph.getSettings())) return;
    let { failed, stopped } = await archiveFinishedConversations({
      ...options,
      stateGraph,
      signal,
    });
    for (let { sessionId, error } of failed) {
      console.error(`[workspace-lifecycle] conversation ${sessionId} is kept as it is: ${error}`);
    }
    if (stopped && stopped !== reported && !signal.aborted) console.error(`[workspace-lifecycle] no conversations are packed now: ${stopped}`);
    reported = stopped;
    if (!isEven) return;
    let { removed, packedBytes, failed: unremoved } = await removeOldConversations({
      ...options,
      ...removalOptions(stateGraph),
      isClockEven,
      signal,
    });
    for (let { sessionId, error } of unremoved) console.error(`[workspace-lifecycle] packed conversation ${sessionId} stays: ${error}`);
    if (removed) console.error(`[workspace-lifecycle] ${removed} packed conversations of finished work were removed (${(packedBytes / 1024 ** 2).toFixed(1)} MB)`);
  };
}

function isDoneCardOp(op) {
  return typeof op?.path === 'string' && op.path.startsWith('workflowCards/') && op.value?.columnId === 'done';
}

/**
 * Reconciles at startup, on the periodic timer and shortly after a card reaches Done. Passes are serialized,
 * so a completion pass never overlaps a timer pass. A failed pass is reported and never stops the timer; the
 * timer does not keep the process alive.
 *
 * @param {ReturnType<typeof createWorkspaceLifecycle>} lifecycle
 * @param {() => ReturnType<typeof normalizeLifecycleSettings>} getSettings
 * @param {{ on: Function, off: Function }} stateGraph - emits `commit` with the operations of each change
 * @param {{ completionDebounceMs?: number, archiveConversations?: (signal: AbortSignal) => Promise<void> }} [options]
 *   `archiveConversations` runs after each pass and is told when the Portal stops
 * @returns {() => void} stop
 */
export function startWorkspaceReconciler(lifecycle, getSettings, stateGraph, {
  completionDebounceMs = COMPLETION_DEBOUNCE_MS,
  archiveConversations,
} = {}) {
  let ending = new AbortController();
  let stopped = false;
  let timer = null;
  let completionTimer = null;
  let chain = Promise.resolve();
  let runPass = async () => {
    try {
      for (let { error } of await prepareConfiguredRoots(getSettings())) {
        if (error) console.error(`[workspace-lifecycle] ${error}. The other roots are not affected.`);
      }
      await lifecycle.reconcile();
    } catch (error) {
      console.error(`[workspace-lifecycle] reconcile failed: ${error.message}. The next pass retries; inventory shows the current state.`);
    }
    try {
      if (!stopped) await archiveConversations?.(ending.signal);
    } catch (error) {
      console.error(`[workspace-lifecycle] packing conversations failed: ${error.message}. The next pass retries.`);
    }
  };
  let pass = () => {
    chain = chain.then(runPass);
    return chain;
  };
  let schedule = () => {
    if (stopped) return;
    let minutes = 15;
    try {
      minutes = getSettings().reconcileMinutes;
    } catch {
      // an invalid saved setting is reported by the next pass; keep the default cadence meanwhile
    }
    timer = setTimeout(() => pass().then(schedule), minutes * 60_000);
    timer.unref();
  };
  let onCommit = ({ ops }) => {
    if (stopped || !ops.some(isDoneCardOp)) return;
    clearTimeout(completionTimer);
    completionTimer = setTimeout(pass, completionDebounceMs);
    completionTimer.unref();
  };
  stateGraph.on('commit', onCommit);
  pass().then(schedule);
  return () => {
    stopped = true;
    ending.abort();
    clearTimeout(timer);
    clearTimeout(completionTimer);
    stateGraph.off('commit', onCommit);
  };
}
