// The owner's activation of a staged Portal release, on the side of the running generation G: check the
// candidate, write the durable activation record, drain, snapshot the state, then start the one-shot
// activator (activator.js), which stops G, starts G+1 from the candidate release, runs the health gate and
// rolls back to G's release on failure. Activation is bound to the candidate commit, the snapshot id and the
// card revision; one activation per candidate and generation.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readReleaseManifest } from './build-identity.js';
import { planDesktopHandover, startDesktopHandover } from './desktop-handover.js';
import { continuityDir, readGeneration } from './generation.js';
import {
  TERMINAL_PHASES,
  advanceActivation,
  createActivation,
  listActivations,
  readActivation,
  snapshotIdFor,
  takeSnapshot,
} from './activation-record.js';

const drainIdOf = activationId => `drain-${activationId}`;
const ACTIVATOR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'activator.js');
export const DEFAULT_DRAIN_DEADLINE_MS = 5 * 60_000;
export const DEFAULT_HEALTH_TIMEOUT_MS = 20_000;

/**
 * @typedef {object} RuntimeCandidate
 * @property {string} commit
 * @property {string} releaseDir
 */

/**
 * The staged release a card carries (its run reported it), or null.
 * @param {object} card
 * @returns {RuntimeCandidate|null}
 */
export function candidateOf(card) {
  let candidate = card?.metadata?.runtimeCandidate;
  if (!candidate || typeof candidate.commit !== 'string' || typeof candidate.releaseDir !== 'string') return null;
  return {
    commit: candidate.commit,
    releaseDir: candidate.releaseDir,
  };
}

/**
 * @param {object} options
 * @param {string} options.stateDir
 * @param {object} options.stateGraph
 * @param {ReturnType<typeof import('./drain.js').createRuntimeDrain>} options.drain
 * @param {() => {commit: string|null, generation: number, releaseDir: string, process: object|null}} options.identity
 * @param {string} options.projectRoot
 * @param {() => number|null} options.getPort
 * @param {(activationId: string, onEnd: () => void) => void} [options.spawnActivator] `onEnd`: the activator has ended
 * @param {() => number} [options.now]
 */
export function createRuntimeActivation({ stateDir, stateGraph, drain, identity, projectRoot, getPort, spawnActivator, now = Date.now }) {
  spawnActivator ??= (activationId, onEnd) => {
    let logFile = path.join(continuityDir(stateDir), 'logs', `${activationId}.log`);
    fs.mkdirSync(path.dirname(logFile), {
      recursive: true,
    });
    let log = fs.openSync(logFile, 'a');
    let env = {
      ...process.env,
    };
    delete env.PORTAL_BACKEND;
    let activator = spawn(process.execPath, [
      ACTIVATOR,
      '--state-dir',
      stateDir,
      '--activation',
      activationId,
    ], {
      detached: true,
      stdio: [
        'ignore',
        log,
        log,
      ],
      env,
    });
    activator.once('exit', onEnd);
    activator.once('error', onEnd);
    activator.unref();
    fs.closeSync(log);
  };

  /** End the hold of an activation this backend survived, so it takes up its work again. */
  async function releaseHold(id) {
    if (drain.active?.id === drainIdOf(id)) await drain.release();
  }

  // This process still runs after its activator ended: the handover did not happen.
  function activatorEnded(id) {
    let record = readActivation(stateDir, id);
    if (record && !TERMINAL_PHASES.has(record.phase)) {
      advanceActivation(stateDir, id, 'failed', now(), {
        detail: {
          reason: 'the activator ended before it stopped this backend',
        },
      });
    }
    releaseHold(id).catch(error => console.error(`[runtime-continuity] hold of ${id} not released:`, error.message));
  }

  function inProgress() {
    return listActivations(stateDir).find(record => !TERMINAL_PHASES.has(record.phase)) ?? null;
  }

  /**
   * Why the candidate cannot be activated now, or null.
   * @param {RuntimeCandidate|null} candidate
   * @returns {{reason: string, detail: string|null}|null}
   */
  function refusal(candidate) {
    if (process.env.PORTAL_DESKTOP_MANAGED === '1') {
      return { reason: 'signed_desktop_release_required', detail: null };
    }
    if (!candidate) return { reason: 'no_candidate', detail: null };
    let current = identity();
    if (candidate.commit === current.commit) return { reason: 'already_active', detail: candidate.commit };
    if (!fs.existsSync(path.join(candidate.releaseDir, 'src', 'node', 'server', 'backend.js'))) {
      return { reason: 'candidate_missing', detail: candidate.releaseDir };
    }
    let manifest = readReleaseManifest(candidate.releaseDir);
    if (manifest?.commit !== candidate.commit) return { reason: 'candidate_mismatch', detail: manifest?.commit ?? null };
    let stateSchema = readGeneration(stateDir)?.stateSchema ?? 0;
    if ((manifest.stateSchema ?? 0) < stateSchema) return { reason: 'schema_newer', detail: `${stateSchema} > ${manifest.stateSchema ?? 0}` };
    let running = inProgress();
    if (running) return { reason: 'activation_in_progress', detail: running.id };
    // An activation this generation survived did not take place: the candidate may be tried again.
    let repeated = listActivations(stateDir).find(record => record.candidate.commit === candidate.commit && record.fromGeneration === current.generation && !['cancelled', 'failed'].includes(record.phase));
    if (repeated) return { reason: 'already_requested', detail: repeated.id };
    return null;
  }

  /**
   * What an activation would do now: the snapshot it binds to and the drain plan.
   * @param {RuntimeCandidate} candidate
   * @param {number|null} cardVersion
   */
  function plan(candidate, cardVersion) {
    let current = identity();
    let tasks = Object.values(stateGraph.get('tasks') ?? {}).filter(task => task?.status === 'running');
    let runs = Object.values(stateGraph.get('workflowRuns') ?? {}).filter(run => ['requested', 'running', 'recovering'].includes(run?.status));
    let decisions = Object.values(stateGraph.get('workflowCards') ?? {}).filter(card => card?.lifecycle === 'awaiting_human' || card?.metadata?.escalation?.status === 'open');
    return {
      snapshotId: snapshotIdFor({
        generation: current.generation,
        candidateSha: candidate.commit,
        cardVersion,
      }),
      current: {
        commit: current.commit,
        generation: current.generation,
        releaseDir: current.releaseDir,
      },
      candidate,
      drain: {
        runningTasks: tasks.length,
        liveRuns: runs.length,
        queued: Object.keys(stateGraph.get('workflowQueueEntries') ?? {}).length,
        pendingDecisions: decisions.length,
      },
    };
  }

  async function handOver(record, deadlineMs) {
    advanceActivation(stateDir, record.id, 'draining', now());
    let drained = await drain.drain({
      drainId: drainIdOf(record.id),
      reason: `Runtime activation ${record.id}: stop at the next safe checkpoint; the run resumes on the new version.`,
      deadlineMs,
      generation: record.fromGeneration,
      activationId: record.id,
    });
    if (drained.outcome !== 'drained') {
      await releaseHold(record.id);
      advanceActivation(stateDir, record.id, 'cancelled', now(), {
        detail: {
          reason: 'drain_deadline',
          unsettled: drained.taskIds.unsettled,
        },
        fields: {
          drain: drained.counts,
        },
      });
      return;
    }
    stateGraph.flush?.();
    let snapshot = takeSnapshot(stateDir, record.snapshotId);
    advanceActivation(stateDir, record.id, 'drained', now(), {
      fields: {
        drain: {
          ...drained.counts,
          drainMs: drained.settledAt - drained.startedAt,
        },
        snapshot: {
          id: snapshot.id,
          files: snapshot.files,
          bytes: snapshot.bytes,
        },
      },
    });
    spawnActivator(record.id, () => activatorEnded(record.id));
  }

  return {
    refusal,
    plan,
    inProgress,
    /**
     * @param {{digest: string}} input
     * @returns {ReturnType<typeof planDesktopHandover>}
     */
    desktopPlan({ digest }) {
      return planDesktopHandover({ stateDir, digest });
    },
    /**
     * @param {{digest: string, commit: string, version: string, commandId: string,
     *   authorization?: import('../main-rights/update-authorization.js').RuntimeAuthorization|null}} input
     * @returns {ReturnType<typeof startDesktopHandover>}
     */
    desktopStart({ digest, commit, version, commandId, authorization = null }) {
      return startDesktopHandover({ stateDir, digest, commit, version, commandId, authorization }, {
        stateGraph, drain, projectRoot, getPort,
      });
    },
    /**
     * Start an activation; the handover runs in the background (drain, snapshot, activator).
     * @param {object} args
     * @param {RuntimeCandidate} args.candidate
     * @param {string|null} args.cardId
     * @param {number|null} args.cardVersion
     * @param {string|null} args.commandId
     * @param {string|null} args.actor
     * @param {string} args.snapshotId the snapshot the owner's preview showed
     * @param {number} [args.deadlineMs]
     * @param {number} [args.healthTimeoutMs]
     * @returns {{ok: boolean, activationId?: string, reason?: string, detail?: string|null}}
     */
    start({ candidate, cardId, cardVersion, commandId, actor, snapshotId, deadlineMs = DEFAULT_DRAIN_DEADLINE_MS, healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS }) {
      let blocked = refusal(candidate);
      if (blocked) return { ok: false, ...blocked };
      let expected = plan(candidate, cardVersion).snapshotId;
      if (snapshotId !== expected) return { ok: false, reason: 'stale_snapshot', detail: expected };
      let current = identity();
      let at = now();
      let record = createActivation(stateDir, {
        id: `act-g${current.generation}-${candidate.commit.slice(0, 12)}-${at.toString(36)}`,
        candidate,
        previous: {
          commit: current.commit,
          releaseDir: current.releaseDir,
        },
        fromGeneration: current.generation,
        fromProcess: current.process,
        snapshotId,
        cardId,
        cardVersion,
        commandId,
        actor,
        port: getPort(),
        projectRoot,
        healthTimeoutMs,
      }, at);
      handOver(record, deadlineMs).catch(error => {
        try {
          advanceActivation(stateDir, record.id, 'failed', now(), {
            detail: {
              reason: error.message,
            },
          });
        } catch { /* the record ended already */ }
        return releaseHold(record.id);
      }).catch(error => console.error(`[runtime-continuity] hold of ${record.id} not released:`, error.message));
      return {
        ok: true,
        activationId: record.id,
      };
    },
  };
}
