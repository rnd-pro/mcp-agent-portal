// Runtime continuity of this backend process: the generation it claimed at start (build identity, fence), the
// drain, the owner's activation of a staged release, and the health report the activator gates on. One per
// backend; other processes (tests, the CLI) never claim a generation and see no fence.
import path from 'node:path';

import { portalStateDir } from '../ops/portal-paths.js';
import { signalDesktopHandover } from '../orchestration/desktop-handover-signal.js';
import { currentBuildIdentity } from './build-identity.js';
import { admissionHold } from './admission-hold.js';
import { candidateOf, createRuntimeActivation } from './activation.js';
import { listActivations } from './activation-record.js';
import { readHandover } from './desktop-recovery.js';
import { createDesktopUpdateMonitor } from './desktop-update-monitor.js';
import { createRuntimeDrain } from './drain.js';
import { claimGeneration, createGenerationFence, readGeneration } from './generation.js';
import { createLoadReconciler } from './load-reconcile.js';
import { createManagedRestart, readManagedRestart } from './managed-restart.js';
import { operationalHealth } from './operational-health.js';
import { scheduleBackendRestart } from '../server/restart-backend.js';
import { pauseIntake, queueStatus, resumeIntake } from '../plugins/tracker-queue/index.js';

const RECHECK_MS = 5000;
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
 * @returns {{commit: string|null, version: string, stateSchema: number, releaseDir: string, generation: number|null, activationId: string|null, process: object|null}}
 */
export function runtimeIdentity() {
  return {
    ...currentBuildIdentity(),
    generation: claimed?.generation ?? null,
    activationId: claimed?.activationId ?? null,
    process: claimed?.process ?? null,
  };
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
  let activation = createRuntimeActivation({
    stateDir,
    stateGraph,
    drain,
    identity: () => ({
      ...runtimeIdentity(),
      generation: claimed?.generation ?? 0,
    }),
    projectRoot,
    getPort,
  });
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
    replaceSelf: onError => scheduleBackendRestart({
      proxyManager,
      projectRoot,
      getPort,
      onError,
    }),
  });
  let desktopUpdates = createDesktopUpdateMonitor({ stateDir });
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

  function identityChecks() {
    let identity = runtimeIdentity();
    let owner = null;
    try {
      owner = readGeneration(stateDir);
    } catch { /* An unreadable generation cannot prove ownership. */ }
    let processIdentity = identity.process;
    let validProcess = Number.isSafeInteger(processIdentity?.pid) && processIdentity.pid === process.pid
      && Number.isFinite(processIdentity.startedAt) && typeof processIdentity.name === 'string'
      && processIdentity.name.length > 0;
    let current = Boolean(validProcess && identity.commit && Number.isSafeInteger(identity.generation)
      && identity.generation > 0 && owner?.generation === identity.generation && owner.commit === identity.commit
      && owner.activationId === identity.activationId && owner.process?.pid === processIdentity.pid
      && owner.process.startedAt === processIdentity.startedAt && owner.process.name === processIdentity.name
      && fence?.isCurrent());
    let schema = Number.isSafeInteger(identity.stateSchema) && identity.stateSchema > 0
      && Number.isSafeInteger(owner?.stateSchema) && owner.stateSchema > 0
      && identity.stateSchema >= owner.stateSchema;
    return [
      { name: 'generation', state: current ? 'ok' : 'failed', detail: null },
      { name: 'schema', state: schema ? 'ok' : 'failed', detail: null },
    ];
  }

  function desktopHandover() {
    let record;
    try {
      record = readHandover(stateDir);
    } catch {
      return { phase: 'unavailable', outcome: null, failure: 'record_unavailable' };
    }
    if (!record) return null;
    let terminal = DESKTOP_HANDOVER_ENDED.includes(record.phase);
    let failure = record.detail || record.reason || record.phase === 'rolled_back';
    return {
      phase: record.phase,
      intakePausedAt: Number.isFinite(record.intakePausedAt) ? record.intakePausedAt : null,
      updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : null,
      intakePauseMs: Number.isFinite(record.intakePauseMs) ? record.intakePauseMs : null,
      outcome: terminal ? record.phase : null,
      failure: failure ? 'handover_failed' : null,
    };
  }

  function reportIdentity() {
    let { commit, version, stateSchema, generation, activationId, process: processIdentity } = runtimeIdentity();
    return { commit, version, stateSchema, generation, activationId, process: processIdentity };
  }

  function notifyMainOfHandover() {
    if (admissionHold() || !claimed || !fence?.isCurrent()) return;
    let record = readHandover(stateDir);
    if (!record || record.stateDir !== stateDir || !['committed', 'rolled_back'].includes(record.phase)) {
      return;
    }
    let commit = record.phase === 'committed' ? record.commit : record.previousCommit;
    if (!commit || claimed.commit !== commit || !Number.isSafeInteger(record.generation)
      || claimed.generation < record.generation
      || (claimed.generation === record.generation && claimed.activationId !== record.id)
      || (claimed.generation > record.generation && claimed.activationId && claimed.activationId !== record.id)) {
      return;
    }
    if (signalDesktopHandover(stateGraph, record)) {
      proxyManager.workflowBoardService?.reconcileTick?.requestTick();
    }
  }

  let settling = false;
  async function settleRestart() {
    if (settling) return;
    settling = true;
    try {
      await managedRestart.settle({
        claimedAt: claimed.claimedAt,
        health,
      });
    } catch (error) {
      console.error('[runtime-continuity] restart record unavailable:', error.message);
    } finally {
      settling = false;
    }
  }

  let handoverError = null;
  let recoveryError = null;
  // Recheck unresolved tasks in load order so a result can be adopted even without a process identity.
  let recheck = setInterval(() => {
    try {
      if (desktopTrialHeld()) return;
      if (identityChecks().some(check => check.state !== 'ok')) return;
      try {
        notifyMainOfHandover();
        handoverError = null;
      } catch (error) {
        let message = error.message ?? String(error);
        if (handoverError !== message) console.error('[runtime-continuity] handover signal unavailable:', message);
        handoverError = message;
      }
      settleRestart();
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
        refusal: activation.refusal(candidate),
      }));
  }

  /**
   * The health the activator gates on. Verified desktop trials defer watcher and pool checks.
   * @returns {Promise<{ok: boolean, checks: Array<{name: string, state: string, detail: string|null}>}>}
   */
  async function health() {
    let held = desktopTrialHeld();
    let deferred = held && verifiedDesktopTrial();
    let identity = identityChecks();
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
    health,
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
