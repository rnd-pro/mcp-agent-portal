// Runtime continuity of this backend process: the generation it claimed at start (build identity, fence), the
// drain, the owner's activation of a staged release, and the health report the activator gates on. One per
// backend; other processes (tests, the CLI) never claim a generation and see no fence.
import path from 'node:path';

import { portalStateDir } from '../ops/portal-paths.js';
import { currentBuildIdentity } from './build-identity.js';
import { claimGeneration, createGenerationFence } from './generation.js';
import { createRuntimeDrain } from './drain.js';
import { candidateOf, createRuntimeActivation } from './activation.js';
import { listActivations } from './activation-record.js';
import { createLoadReconciler } from './load-reconcile.js';
import { identityState, readProcessTable } from '../../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { operationalHealth } from './operational-health.js';
import { pauseIntake, queueStatus, resumeIntake } from '../plugins/tracker-queue/index.js';

const RECHECK_MS = 5000;
const POOL_CHECK_TIMEOUT_MS = 3000;
const CANDIDATES_SHOWN = 10;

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

  // A task whose agent process was still alive at load is checked again until the process ends; then the
  // same order as at load decides it (a result, the checkpoint, else lost).
  let recoveryError = null;
  let recheck = setInterval(() => {
    try {
      if (fence && !fence.isCurrent()) return;
      let tasks = Object.entries(stateGraph.get('tasks') ?? {}).filter(([, task]) =>
        task?.status === 'running' && task.continuity?.outcome === 'process_alive');
      if (tasks.length) {
        let table = readProcessTable();
        if (!table.rows.size) throw new Error('The process table is unavailable.');
        let reconcile = createLoadReconciler({
          ledgerDir: process.env.AGENT_POOL_LEDGER_DIR || path.join(stateDir, 'agent-pool-ledger'),
          runControlsDir: path.join(stateDir, 'run-controls'),
          readTable: () => table,
        });
        let ops = [];
        for (let [taskId, task] of tasks) {
          let identity = task.continuity.process;
          if (!Number.isInteger(identity?.pid) || identity.pid <= 0 || !Number.isFinite(identity.startedAt)
            || typeof identity.name !== 'string' || !identity.name) continue;
          if (!['gone', 'reused'].includes(identityState(identity, table))) continue;
          let decided = reconcile(taskId, task);
          if (decided.outcome !== 'process_alive') {
            ops.push({ op: 'set', path: `tasks/${taskId}`, value: decided.task });
          }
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

  return {
    drain,
    activation,
    /**
     * The health the activator gates on: every check ok or skipped.
     * @returns {Promise<{ok: boolean, checks: Array<{name: string, state: string, detail: string|null}>}>}
     */
    async health() {
      let checks = [
        {
          name: 'state',
          state: stateGraph.version >= 0 ? 'ok' : 'failed',
          detail: `version ${stateGraph.version}`,
        },
        {
          name: 'generation',
          state: fence?.isCurrent() ? 'ok' : 'failed',
          detail: `own ${fence?.generation ?? null}, state ${fence?.current() ?? null}`,
        },
        watcherCheck(),
        await poolCheck(),
      ];
      return {
        ok: checks.every(check => check.state === 'ok' || check.state === 'skipped'),
        checks,
      };
    },
    status() {
      return {
        identity: runtimeIdentity(),
        candidates: candidates(),
        drain: drain.active,
        activations: listActivations(stateDir).slice(0, 5),
        loadOutcomes: stateGraph.loadOutcomes ?? [],
        operationalHealth: operationalHealth(stateGraph, { recoveryError }),
      };
    },
    stop() {
      clearInterval(recheck);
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
