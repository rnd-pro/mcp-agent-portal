// Runtime continuity of this backend process: the generation it claimed at start (build identity, fence), the
// drain, the owner's activation of a staged release, and the health report the activator gates on. One per
// backend; other processes (tests, the CLI) never claim a generation and see no fence.
import path from 'node:path';

import { portalStateDir } from '../ops/portal-paths.js';
import { resolveAgentPoolIdentity } from '../proxy/bundled-servers.js';
export { resolveAgentPoolIdentity } from '../proxy/bundled-servers.js';
import { currentBuildIdentity, hasRecoverableBuild } from './build-identity.js';
import { admissionHold } from './admission-hold.js';
import { candidateOf, createRuntimeActivation } from './activation.js';
import { listActivations } from './activation-record.js';
import {
  cancelInterruptedDrain,
  formatHandoverSummary,
  removeAbandonedCopies,
} from './desktop-handover.js';
export { formatHandoverSummary } from './desktop-handover.js';
import { readHandover } from './desktop-recovery.js';
import { createDesktopUpdateMonitor } from './desktop-update-monitor.js';
import { createRuntimeDrain } from './drain.js';
import { createChangeResults } from './change-results.js';
import { claimGeneration, completeClaim, createGenerationFence, readGeneration } from './generation.js';
import { identityChecks } from './identity-checks.js';
import { createLoadReconciler } from './load-reconcile.js';
import { createManagedRestart, readManagedRestart } from './managed-restart.js';
import { operationalHealth } from './operational-health.js';
import { scheduleBackendRestart } from '../server/restart-backend.js';
import { createPublicationOf } from './development-publication-runtime.js';
import { pauseIntake, queueStatus, resumeIntake } from '../plugins/tracker-queue/index.js';

const RECHECK_MS = 5000;
// A read of the process table can block for 5 s.
const IDENTITY_RETRY_MS = 30_000;
const POOL_CHECK_TIMEOUT_MS = 3000;
const CANDIDATES_SHOWN = 10;
const DESKTOP_TRIAL_PREFIX = 'desktop-trial:';
const DESKTOP_HANDOVER_ENDED = ['committed', 'rolled_back', 'cancelled'];

/** @type {import('./generation.js').GenerationRecord|null} */
let claimed = null;
/** @type {ReturnType<typeof createGenerationFence>|null} */
let fence = null;
/** @type {ReturnType<typeof createService>|null} */
let service = null;

/**
 * Claim the next generation of this installation's state. Called once by the backend before it loads state;
 * an activator passes the generation it expects (PORTAL_RUNTIME_GENERATION) and a mismatch stops the start.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {import('./generation.js').GenerationRecord}
 */
export function claimRuntimeGeneration(env = process.env) {
  let expected = env.PORTAL_RUNTIME_GENERATION ? Number(env.PORTAL_RUNTIME_GENERATION) : undefined;
  claimed = claimGeneration({
    stateDir: portalStateDir(env),
    identity: currentBuildIdentity(),
    expected,
    activationId: env.PORTAL_RUNTIME_ACTIVATION || null,
  });
  fence = createGenerationFence({
    stateDir: portalStateDir(env),
    generation: claimed.generation,
  });
  return claimed;
}

/** @returns {ReturnType<typeof createGenerationFence>|null} the fence of this backend's generation */
export function runtimeFence() {
  return fence;
}

/**
 * The build identity with the generation this process runs as (null outside a backend).
 * @returns {{
 *   commit: string|null,
 *   version: string|null,
 *   agentPool: import('./build-identity.js').BundledPackageIdentity,
 *   stateSchema: number,
 *   releaseDir: string,
 *   generation: number|null,
 *   activationId: string|null,
 *   process: object|null,
 * }}
 */
export function runtimeIdentity() {
  return {
    ...currentBuildIdentity(),
    generation: claimed?.generation ?? null,
    activationId: claimed?.activationId ?? null,
    process: claimed?.process ?? null,
  };
}

/**
 * @param {ReturnType<typeof runtimeIdentity>} identity
 * @param {import('./generation.js').GenerationRecord|null} owner
 * @param {boolean} fenceCurrent
 * @returns {{reason: string, detail: null}|null}
 */
export function recoveryRefusal(identity, owner, fenceCurrent) {
  let checks = identityChecks({
    identity,
    owner,
    fenceCurrent,
  });
  if (checks.some(check => check.state !== 'ok') || !hasRecoverableBuild(identity)) {
    return {
      reason: 'previous_runtime_unrecoverable',
      detail: null,
    };
  }
  return null;
}

/** @returns {ReturnType<typeof createService>|null} */
export function runtimeContinuity() {
  return service;
}

/**
 * @param {object} options
 * @param {object} options.stateGraph
 * @param {object} options.proxyManager
 * @param {string} options.projectRoot
 * @param {() => number|null} options.getPort
 */
function createService({ stateGraph, proxyManager, projectRoot, getPort }) {
  let stateDir = portalStateDir();
  let callPool = (name, args, timeoutMs = 60_000) => proxyManager.requestFromChild('agent-pool', 'tools/call', {
    name,
    arguments: args,
  }, timeoutMs);
  let drain = createRuntimeDrain({
    stateGraph,
    callPool,
    intake: {
      pause: pauseIntake,
      resume: resumeIntake,
    },
  });
  let runtimeActivation = createRuntimeActivation({
    stateDir,
    stateGraph,
    drain,
    identity: () => ({
      ...runtimeIdentity(),
      generation: claimed?.generation ?? 0,
    }),
    projectRoot,
    getPort,
    reportLast: () => results.report(),
  });
  function readOwner() {
    try {
      return readGeneration(stateDir);
    } catch {
      return null;
    }
  }
  let recoveryBlocked = () => recoveryRefusal(runtimeIdentity(), readOwner(), fence?.isCurrent() ?? false);
  let activation = {
    ...runtimeActivation,
    refusal(candidate) {
      return recoveryBlocked() ?? runtimeActivation.refusal(candidate);
    },
    start(input) {
      let blocked = recoveryBlocked();
      return blocked ? { ok: false, ...blocked } : runtimeActivation.start(input);
    },
  };
  let managedRestart = createManagedRestart({
    stateDir,
    stateGraph,
    drain,
    identity: () => ({
      ...runtimeIdentity(),
      generation: claimed?.generation ?? 0,
    }),
    otherHandover() {
      let phase = desktopHandover()?.phase;
      if (phase && !DESKTOP_HANDOVER_ENDED.includes(phase)) return 'desktop_handover_in_progress';
      return activation.inProgress()?.fromGeneration === claimed?.generation ? 'activation_in_progress' : null;
    },
    reportLast: () => results.report(),
    replaceSelf: (onError, options) => scheduleBackendRestart({
      proxyManager,
      projectRoot,
      getPort,
      onError,
      signal: options?.signal,
    }),
  });
  let desktopUpdates = createDesktopUpdateMonitor({
    stateDir,
    identity: runtimeIdentity,
  });
  desktopUpdates.start();

  function desktopTrialHeld() {
    return admissionHold()?.drainId.startsWith(DESKTOP_TRIAL_PREFIX) ?? false;
  }

  // The hold is set by the trial before this service attaches. A terminal phase can be visible briefly
  // before the trial watcher clears the hold.
  function verifiedDesktopTrial() {
    if (!desktopTrialHeld()) return false;
    try {
      let hold = admissionHold();
      let record = readHandover(stateDir);
      let restoring = ['restoring', 'rolled_back'].includes(record?.phase);
      let validPhase = ['candidate_starting', 'committed', 'restoring', 'rolled_back'].includes(record?.phase);
      return Boolean(record?.id && validPhase
        && hold.drainId === `${DESKTOP_TRIAL_PREFIX}${record.id}` && claimed?.activationId === record.id
        && claimed.generation === record.generation && claimed.commit
        && claimed.commit === (restoring ? record.previousCommit : record.commit));
    } catch {
      return false;
    }
  }

  function ownershipChecks(needsCommit = true) {
    return identityChecks({
      identity: runtimeIdentity(),
      owner: readOwner(),
      fenceCurrent: Boolean(fence?.isCurrent()),
      needsCommit,
    });
  }

  function desktopHandover() {
    let record;
    try {
      record = readHandover(stateDir);
    } catch {
      return { phase: 'unavailable', outcome: null, failure: 'record_unavailable' };
    }
    return formatHandoverSummary(record);
  }

  function reportIdentity() {
    let {
      commit,
      version,
      stateSchema,
      generation,
      activationId,
      process: processIdentity,
    } = runtimeIdentity();
    return {
      commit,
      version,
      agentPool: resolveAgentPoolIdentity(proxyManager),
      stateSchema,
      generation,
      activationId,
      process: processIdentity,
    };
  }

  let results = createChangeResults({
    stateDir,
    stateGraph,
    claimed: () => claimed,
    wake: () => proxyManager.workflowBoardService?.reconcileTick?.requestTick(),
  });

  let publication = createPublicationOf({
    stateDir,
    stateGraph,
    projectRoot,
    owns: () => ownershipChecks(false).every(check => check.state === 'ok'),
    reportLast: () => results.report(),
  });

  let healthWithoutCommit = () => health({ needsCommit: false });
  let settling = false;
  let copiesRemoved = false;
  async function settleRestart() {
    if (settling) return;
    settling = true;
    try {
      await managedRestart.settle({
        claimedAt: claimed.claimedAt,
        health: healthWithoutCommit,
      });
      if (readHandover(stateDir)?.phase === 'draining' && !admissionHold() && (await healthWithoutCommit()).ok) {
        cancelInterruptedDrain({ stateDir, own: claimed });
      }
      if (!copiesRemoved) copiesRemoved = removeAbandonedCopies({ stateDir });
      if (!admissionHold()) results.report();
      await results.reportSupervisorFailure(healthWithoutCommit);
    } catch (error) {
      console.error('[runtime-continuity] restart or failure record unavailable:', error.message);
    } finally {
      settling = false;
    }
  }

  let identityReadAt = claimed?.claimedAt ?? 0;
  let handoverError = null;
  let publicationError = null;
  let recoveryError = null;
  // Recheck unresolved tasks in load order so a result can be adopted even without a process identity.
  let recheck = setInterval(() => {
    try {
      if (claimed && !claimed.process && Date.now() - identityReadAt >= IDENTITY_RETRY_MS) {
        claimed = completeClaim(stateDir, claimed);
        identityReadAt = Date.now();
      }
      if (desktopTrialHeld()) return;
      if (ownershipChecks(false).some(check => check.state !== 'ok')) return;
      try {
        if (!admissionHold()) results.recheck();
        handoverError = null;
      } catch (error) {
        let message = error.message ?? String(error);
        if (handoverError !== message) console.error('[runtime-continuity] result of a restart or an update unavailable:', message);
        handoverError = message;
      }
      settleRestart();
      if (!claimed.commit) return;
      // Not while the runtime drains: the next backend goes on with the record.
      if (!admissionHold()) {
        publication.tick().catch((error) => {
          if (publicationError !== error.message) console.error('[development-publication] not continued:', error.message);
          publicationError = error.message;
        });
      }
      let tasks = Object.entries(stateGraph.get('tasks') ?? {}).filter(([, task]) =>
        task?.status === 'running'
        && ['process_alive', 'process_unverified'].includes(task.continuity?.outcome));
      if (tasks.length) {
        let reconcile = createLoadReconciler({
          ledgerDir: process.env.AGENT_POOL_LEDGER_DIR || path.join(stateDir, 'agent-pool-ledger'),
          runControlsDir: path.join(stateDir, 'run-controls'),
        });
        let ops = [];
        for (let [taskId, task] of tasks) {
          let decided = reconcile(taskId, task);
          let previous = task.continuity;
          let next = decided.task.continuity;
          let sameProcess = previous.process?.pid === next.process?.pid
            && previous.process?.startedAt === next.process?.startedAt
            && previous.process?.name === next.process?.name;
          if (previous.outcome === decided.outcome && sameProcess) continue;
          ops.push({ op: 'set', path: `tasks/${taskId}`, value: decided.task });
        }
        if (ops.length) stateGraph.commit(ops, 'runtime-continuity');
      }
      recoveryError = null;
    } catch (error) {
      let message = error.message ?? String(error);
      if (recoveryError !== message) console.error('[runtime-continuity] recheck unavailable:', message);
      recoveryError = message;
    }
  }, RECHECK_MS);
  recheck.unref?.();

  async function poolCheck() {
    if (!proxyManager.servers?.has('agent-pool')) return { name: 'pool', state: 'skipped', detail: 'not configured' };
    try {
      let answer = await callPool('list_tasks', {}, POOL_CHECK_TIMEOUT_MS);
      return { name: 'pool', state: answer?.isError ? 'unavailable' : 'ok', detail: null };
    } catch (error) {
      return { name: 'pool', state: 'unavailable', detail: error.message };
    }
  }

  function watcherCheck() {
    let loader = proxyManager.pluginLoader;
    let config = loader?.config?.['tracker-queue'];
    if (!config || config.enabled === false) return { name: 'watcher', state: 'skipped', detail: 'not configured' };
    let status = queueStatus();
    if (status.refused) return { name: 'watcher', state: 'failed', detail: status.refused.reason };
    if (loader.activePlugins?.has('tracker-queue')) return { name: 'watcher', state: status.running ? 'ok' : 'pending', detail: 'active' };
    if (loader.standbyPlugins?.has('tracker-queue')) return { name: 'watcher', state: 'ok', detail: 'standby' };
    return { name: 'watcher', state: 'pending', detail: 'starting' };
  }

  // The cards that carry a staged release, with the reason one cannot be activated now.
  function candidates() {
    let blocked = recoveryBlocked();
    return Object.values(stateGraph.get('workflowCards') ?? {})
      .map(card => ({
        card,
        candidate: candidateOf(card),
      }))
      .filter(item => item.candidate)
      .sort((a, b) => (b.card.updatedAt ?? 0) - (a.card.updatedAt ?? 0))
      .slice(0, CANDIDATES_SHOWN)
      .map(({ card, candidate }) => ({
        cardId: card.id,
        title: card.title ?? card.id,
        version: card.version,
        ...candidate,
        refusal: blocked ?? runtimeActivation.refusal(candidate),
      }));
  }

  /**
   * The health the activator gates on. Verified desktop trials defer watcher and pool checks.
   * @param {{needsCommit?: boolean}} [options]
   * @returns {Promise<{ok: boolean, checks: Array<{name: string, state: string, detail: string|null}>}>}
   */
  async function health({ needsCommit = true } = {}) {
    let held = desktopTrialHeld();
    let deferred = held && verifiedDesktopTrial();
    let identity = ownershipChecks(needsCommit);
    let checks = [
      {
        name: 'state',
        state: stateGraph.version >= 0 ? 'ok' : 'failed',
        detail: `version ${stateGraph.version}`,
      },
      ...identity,
    ];
    if (held) {
      checks.push(
        { name: 'desktop_trial', state: deferred ? 'ok' : 'failed', detail: null },
        { name: 'watcher', state: 'deferred', detail: 'desktop trial hold' },
        { name: 'pool', state: 'deferred', detail: 'desktop trial hold' },
      );
    } else if (checks.every(check => check.state === 'ok')) {
      checks.push(watcherCheck(), await poolCheck());
    } else {
      checks.push(
        { name: 'watcher', state: 'unavailable', detail: 'runtime identity unavailable' },
        { name: 'pool', state: 'unavailable', detail: 'runtime identity unavailable' },
      );
    }
    return {
      ok: checks.every(check => check.state === 'ok' || check.state === 'skipped'
        || (deferred && check.state === 'deferred')),
      checks,
    };
  }

  return {
    drain,
    activation,
    managedRestart,
    desktopUpdates,
    desktopHandover,
    publication,
    health,
    identity: reportIdentity,
    status() {
      return {
        identity: reportIdentity(),
        candidates: candidates(),
        drain: drain.active,
        activations: listActivations(stateDir).slice(0, 5),
        loadOutcomes: stateGraph.loadOutcomes ?? [],
        operationalHealth: operationalHealth(stateGraph, { recoveryError }),
        desktopHandover: desktopHandover(),
        managedRestart: readManagedRestart(stateDir),
        desktopUpdates: desktopUpdates.status(),
      };
    },
    stop() {
      clearInterval(recheck);
      desktopUpdates.stop();
      managedRestart.stop();
    },
  };
}

/**
 * @param {Parameters<typeof createService>[0]} options
 * @returns {ReturnType<typeof createService>}
 */
export function attachRuntimeContinuity(options) {
  service?.stop();
  service = createService(options);
  return service;
}

/** @returns {Record<string, unknown>} the build identity fields of the port file */
export function runtimePortFields() {
  let identity = runtimeIdentity();
  return {
    commit: identity.commit,
    stateSchema: identity.stateSchema,
    generation: identity.generation,
    releaseDir: identity.releaseDir,
  };
}
