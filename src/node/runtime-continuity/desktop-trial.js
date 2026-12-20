import fs from 'node:fs';
import path from 'node:path';

import { portalStateDir } from '../ops/portal-paths.js';
import { pauseIntake, resumeIntake } from '../plugins/tracker-queue/index.js';
import { admissionHold, clearAdmissionHold, setAdmissionHold } from './admission-hold.js';
import { currentBuildIdentity } from './build-identity.js';
import { continuityDir, readGeneration } from './generation.js';

const POLL_MS = 200;

function clearLaunchIdentity(env) {
  delete env.PORTAL_DESKTOP_TRIAL;
  delete env.PORTAL_RUNTIME_GENERATION;
  delete env.PORTAL_RUNTIME_ACTIVATION;
}

/**
 * Hold a desktop launch until its commanded handover phase completes.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{held: boolean, port: number, watch: (onCommit: () => void) => () => void}|null}
 */
export function beginDesktopTrial(env = process.env) {
  if (env.PORTAL_DESKTOP_TRIAL === undefined) {
    if (env.PORTAL_RUNTIME_GENERATION !== undefined || env.PORTAL_RUNTIME_ACTIVATION !== undefined) {
      throw new Error('Desktop launch identity requires a handover ID.');
    }
    return null;
  }

  let id = env.PORTAL_DESKTOP_TRIAL;
  let generation = Number(env.PORTAL_RUNTIME_GENERATION);
  let commit = currentBuildIdentity().commit;
  let stateDir = portalStateDir(env);
  let file = path.join(continuityDir(stateDir), 'desktop-handover.json');
  if (!id || id !== env.PORTAL_RUNTIME_ACTIVATION || !Number.isSafeInteger(generation) ||
    generation < 1 || !commit) {
    throw new Error('Desktop trial has no valid activation, generation, or build identity.');
  }

  function readPhase() {
    let record = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (record.id !== id || record.generation !== generation ||
      !Number.isInteger(record.port) || record.port < 1 || record.port > 65535 ||
      (record.candidate && record.candidate.commit !== record.commit)) {
      throw new Error('Desktop trial does not match the durable handover record.');
    }
    let restoring = ['restoring', 'rolled_back'].includes(record.phase);
    let expectedCommit = restoring ? record.previousCommit : record.commit;
    if (!['candidate_starting', 'committed', 'restoring', 'rolled_back'].includes(record.phase) ||
      expectedCommit !== commit) {
      throw new Error('Desktop trial build or phase does not match the handover.');
    }
    return record;
  }

  let record = readPhase();
  let initialPhase = record.phase;
  let port = record.port;
  let terminalPhase = ['restoring', 'rolled_back'].includes(initialPhase) ? 'rolled_back' : 'committed';
  if (initialPhase === terminalPhase) {
    // The supervisor can retain launch values on later restarts.
    let owner = readGeneration(stateDir);
    if (!owner || owner.commit !== commit || owner.generation < generation ||
      (owner.generation === generation && owner.activationId !== id)) {
      throw new Error('The completed desktop generation is not recorded.');
    }
    clearLaunchIdentity(env);
    return null;
  }

  let drainId = `desktop-trial:${id}`;
  setAdmissionHold({ reason: 'Desktop handover is awaiting completion.', drainId });
  pauseIntake('Desktop handover is awaiting completion.');
  let held = true;

  return {
    port,
    get held() {
      return held;
    },
    watch(onCommit) {
      let timer = setInterval(() => {
        try {
          let current = readPhase();
          let phase = current.phase;
          let owner = readGeneration(stateDir);
          if (current.port !== port || ![initialPhase, terminalPhase].includes(phase) ||
            owner?.generation !== generation ||
            owner.activationId !== id || owner.commit !== commit || owner.process?.pid !== process.pid ||
            admissionHold()?.drainId !== drainId) {
            throw new Error('Desktop trial lost its generation or admission hold.');
          }
          if (phase !== terminalPhase) return;
          clearInterval(timer);
          held = false;
          clearLaunchIdentity(env);
          clearAdmissionHold();
          resumeIntake();
          onCommit();
        } catch (error) {
          clearInterval(timer);
          console.error(`[portal] Desktop trial failed: ${error.message}`);
          process.exit(1);
        }
      }, POLL_MS);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}
