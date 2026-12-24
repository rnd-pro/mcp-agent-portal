#!/usr/bin/env node
// The one-shot activator: a detached process, not a daemon. It carries one activation from "drained" to
// "committed" or "rolled_back", and it also runs on its own while Portal is down (an offline rollback).
//
//   activator.js --state-dir <dir> --activation <id>
//     stop generation G (by its recorded process identity), start G+1 from the candidate release, wait for the
//     health gate; on failure stop G+1 and start G's release again. Every phase is written to the record.
//   activator.js --state-dir <dir> --rollback [--release-dir <dir>] [--port <port>] [--project-root <dir>]
//     with Portal down: start the previous release of the latest activation (or the given release) and wait
//     for its health gate. Recorded as an activation of its own.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { agentStartRefusal } from '../server/agent-start-guard.js';
import { readReleaseManifest, readBuildIdentity } from './build-identity.js';
import { continuityDir, readGeneration } from './generation.js';
import { advanceActivation, createActivation, listActivations, readActivation } from './activation-record.js';
import { readProcessIdentity } from '../../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { ENDED_STATES, healthGate, releaseRuns, startRelease, stopProcess, stopRelease } from './release-launch.js';

/**
 * @param {string} stateDir
 * @param {string} id
 * @returns {string}
 */
function logFileFor(stateDir, id) {
  return path.join(continuityDir(stateDir), 'logs', `${id}.backend.log`);
}

function isDesktopRelease(releaseDir) {
  return typeof releaseDir === 'string' &&
    releaseDir.split(path.sep).some(part => part.endsWith('.app'));
}

/**
 * Start a release as the next generation and wait for its health gate.
 * @param {object} options
 * @param {string} options.stateDir
 * @param {import('./activation-record.js').ActivationRecord} options.record
 * @param {{commit: string|null, releaseDir: string}} options.release
 * @param {string} options.logId
 * @returns {Promise<{ok: boolean, generation: number, identity: object|null, child: import('node:child_process').ChildProcess, gate: object}>}
 */
async function startAndGate({ stateDir, record, release, logId }) {
  let generation = (readGeneration(stateDir)?.generation ?? 0) + 1;
  let started = startRelease({
    releaseDir: release.releaseDir,
    projectRoot: record.projectRoot,
    port: record.port,
    generation,
    activationId: record.id,
    logFile: logFileFor(stateDir, logId),
  });
  let gate = await healthGate({
    port: record.port,
    expect: {
      generation,
      commit: release.commit,
    },
    timeoutMs: record.healthTimeoutMs,
    alive: () => releaseRuns(started.child),
  });
  return {
    ok: gate.ok,
    generation,
    identity: started.identity ?? readProcessIdentity(started.pid),
    child: started.child,
    gate,
  };
}

/**
 * @param {string} stateDir
 * @param {import('./activation-record.js').ActivationRecord} record
 * @param {number} handoverStart
 * @param {string} reason
 * @param {import('node:child_process').ChildProcess|null} candidate the candidate process to stop first
 * @returns {Promise<number>} exit code
 */
async function rollBack(stateDir, record, handoverStart, reason, candidate) {
  let rollbackStart = Date.now();
  advanceActivation(stateDir, record.id, 'rolling_back', rollbackStart, {
    detail: {
      reason,
    },
  });
  let candidateStop = candidate ? await stopRelease(candidate) : 'gone';
  if (!ENDED_STATES.has(candidateStop)) {
    advanceActivation(stateDir, record.id, 'failed', Date.now(), {
      detail: {
        reason: `the candidate did not stop (${candidateStop}); the previous release was not started beside it`,
      },
    });
    return 1;
  }
  let restored = await startAndGate({
    stateDir,
    record,
    release: record.previous,
    logId: `${record.id}.rollback`,
  });
  let at = Date.now();
  advanceActivation(stateDir, record.id, restored.ok ? 'rolled_back' : 'failed', at, {
    detail: restored.ok ? { candidateStop } : { reason: `rollback health gate: ${restored.gate.reason}` },
    fields: {
      result: {
        generation: restored.generation,
        process: restored.identity,
        failure: reason,
        rollbackMs: at - rollbackStart,
        handoverMs: at - handoverStart,
      },
    },
  });
  return restored.ok ? 2 : 1;
}

/**
 * @param {string} stateDir
 * @param {string} id
 * @returns {Promise<number>} exit code: 0 committed, 2 rolled back, 1 failed
 */
export async function runActivation(stateDir, id) {
  let record = readActivation(stateDir, id);
  if (!record) throw new Error(`Activation ${id} is not recorded.`);
  if (isDesktopRelease(record.previous.releaseDir) || isDesktopRelease(record.candidate.releaseDir)) {
    throw new Error('Managed desktop releases require Runtime Control and the desktop recovery helper.');
  }
  if (record.phase !== 'drained') throw new Error(`Activation ${id} is ${record.phase}, not drained.`);
  let handoverStart = Date.now();
  advanceActivation(stateDir, id, 'stopping', handoverStart);
  let stopped = await stopProcess(record.fromProcess, { graceMs: 10_000 });
  if (!ENDED_STATES.has(stopped)) {
    advanceActivation(stateDir, id, 'failed', Date.now(), {
      detail: {
        reason: stopped === 'unproven'
          ? `generation ${record.fromGeneration} was told to stop, but its end is not proven; no other release was started`
          : `generation ${record.fromGeneration} did not stop (${stopped})`,
      },
    });
    return 1;
  }
  let stoppedAt = Date.now();
  let manifest = readReleaseManifest(record.candidate.releaseDir);
  let stateSchema = readGeneration(stateDir)?.stateSchema ?? 0;
  if (!manifest || (manifest.stateSchema ?? 0) < stateSchema) {
    return rollBack(stateDir, record, handoverStart, 'candidate state schema is older than the state', null);
  }
  advanceActivation(stateDir, id, 'starting', stoppedAt, {
    detail: {
      previous: stopped,
    },
  });
  let candidate = await startAndGate({
    stateDir,
    record,
    release: record.candidate,
    logId: id,
  });
  if (!candidate.ok) return rollBack(stateDir, record, handoverStart, `health gate: ${candidate.gate.reason}`, candidate.child);
  let at = Date.now();
  advanceActivation(stateDir, id, 'committed', at, {
    fields: {
      result: {
        generation: candidate.generation,
        process: candidate.identity,
        stopMs: stoppedAt - handoverStart,
        healthMs: candidate.gate.elapsedMs,
        handoverMs: at - handoverStart,
      },
    },
  });
  return 0;
}

/**
 * Offline recovery while Portal is down: start a release (the previous one of the latest activation by
 * default) as the next generation, behind the same health gate.
 * @param {object} options
 * @param {string} options.stateDir
 * @param {string} [options.releaseDir]
 * @param {number} [options.port]
 * @param {string} [options.projectRoot]
 * @param {number} [options.healthTimeoutMs]
 * @returns {Promise<number>} exit code
 */
export async function runOfflineRollback({ stateDir, releaseDir, port, projectRoot, healthTimeoutMs = 20_000 }) {
  let latest = listActivations(stateDir)[0] ?? null;
  let target = releaseDir ?? latest?.previous.releaseDir ?? readGeneration(stateDir)?.releaseDir;
  if (!target) throw new Error('No release to start: give --release-dir.');
  if (isDesktopRelease(target) || isDesktopRelease(readGeneration(stateDir)?.releaseDir)) {
    throw new Error('Use the desktop recovery helper for a managed desktop installation.');
  }
  let release = {
    commit: readBuildIdentity(target).commit,
    releaseDir: target,
  };
  let at = Date.now();
  let record = createActivation(stateDir, {
    id: `rollback-${at.toString(36)}`,
    candidate: release,
    previous: release,
    fromGeneration: readGeneration(stateDir)?.generation ?? 0,
    fromProcess: null,
    snapshotId: latest?.snapshotId ?? 'none',
    cardId: null,
    cardVersion: null,
    commandId: null,
    actor: 'offline-rollback',
    port: port ?? latest?.port ?? 0,
    projectRoot: projectRoot ?? latest?.projectRoot ?? process.cwd(),
    healthTimeoutMs,
  }, at);
  advanceActivation(stateDir, record.id, 'starting', Date.now());
  let started = await startAndGate({
    stateDir,
    record,
    release,
    logId: record.id,
  });
  let done = Date.now();
  advanceActivation(stateDir, record.id, started.ok ? 'committed' : 'failed', done, {
    detail: started.ok ? undefined : { reason: started.gate.reason },
    fields: {
      result: {
        generation: started.generation,
        process: started.identity,
        healthMs: started.gate.elapsedMs,
        rollbackMs: done - at,
      },
    },
  });
  return started.ok ? 0 : 1;
}

async function main() {
  let refusal = agentStartRefusal();
  if (refusal) throw new Error(refusal);
  let { values } = parseArgs({
    options: {
      'state-dir': { type: 'string' },
      activation: { type: 'string' },
      rollback: { type: 'boolean' },
      'release-dir': { type: 'string' },
      port: { type: 'string' },
      'project-root': { type: 'string' },
    },
  });
  let stateDir = values['state-dir'];
  if (!stateDir) throw new Error('--state-dir is required.');
  if (values.rollback) {
    return runOfflineRollback({
      stateDir,
      releaseDir: values['release-dir'],
      port: values.port ? Number(values.port) : undefined,
      projectRoot: values['project-root'],
    });
  }
  if (!values.activation) throw new Error('--activation or --rollback is required.');
  return runActivation(stateDir, values.activation);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(code => {
    process.exitCode = code;
  }, error => {
    process.stderr.write(`[activator] ${error.message}\n`);
    process.exitCode = 1;
  });
}
