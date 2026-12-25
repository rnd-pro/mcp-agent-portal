import crypto from 'node:crypto';
import path from 'node:path';

import { OperationLedger } from '../../../packages/agent-pool-mcp/src/operations/operation-ledger.js';
import { ACTIVE_STATES } from '../../../packages/agent-pool-mcp/src/operations/lease-scheduler.js';
import { processExists } from '../../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { conversationFolders, conversationTotals } from '../../../packages/agent-pool-mcp/src/runner/conversation-archive.js';
import { portalStatePath } from '../ops/portal-paths.js';
import { getStateGraph } from '../state-graph.js';
import { archiveFinishedConversations } from './conversations.js';
import { isPublicationInBase } from './durable-outcome.js';
import { prepareManagedLayout } from './managed-folders.js';
import { createRegistry } from './registry.js';
import { createWorkspaceLifecycle } from './service.js';
import { allManagedRoots } from './exclusion.js';
import { archivesConversations, normalizeLifecycleSettings } from './settings.js';

const COMPLETION_DEBOUNCE_MS = 2000;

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
 * @param {{ completionDebounceMs?: number, conversationsFinishedAt?: (cardId: string) => number|null }} [options]
 *   `conversationsFinishedAt` tells when a card was finished; without it no conversation is packed
 * @returns {() => void} stop
 */
export function startWorkspaceReconciler(lifecycle, getSettings, stateGraph, {
  completionDebounceMs = COMPLETION_DEBOUNCE_MS,
  conversationsFinishedAt,
} = {}) {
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
      if (!conversationsFinishedAt || stopped || !archivesConversations(getSettings())) return;
      let { failed } = await archiveFinishedConversations({
        stateGraph,
        finishedAt: conversationsFinishedAt,
      });
      for (let { sessionId, error } of failed) {
        console.error(`[workspace-lifecycle] conversation ${sessionId} is kept as it is: ${error}`);
      }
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
    clearTimeout(timer);
    clearTimeout(completionTimer);
    stateGraph.off('commit', onCommit);
  };
}
