// Runtime Control owns approval. The copied helper owns replacement and offline recovery.
import { execFile, spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { readProcessIdentity } from '../../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { tryFileLock } from '../ops/file-lock.js';
import { resumeIntake } from '../plugins/tracker-queue/index.js';
import { admissionHold, clearAdmissionHold } from './admission-hold.js';
import {
  currentBuildIdentity,
  hasRecoverableBuild,
  validCommit,
  validVersion,
} from './build-identity.js';
import { verifyDesktopCandidate } from './desktop-candidate.js';
import { takeHelperLock } from './desktop-helper-lock.js';
import { handoverFile, readHandover, treeDigest, writeDurable } from './desktop-recovery.js';
import { desktopError } from './desktop-error-codes.js';
import { continuityDir, readGeneration } from './generation.js';
import { DRAIN_DEADLINE_MS } from './managed-restart.js';
import { untilRecorded } from './record-retry.js';
import { processState } from './release-launch.js';

/** @type {Map<string, DesktopHandoverPlan>} */
const previews = new Map();
const exec = promisify(execFile);
const desktopDrainId = id => `desktop-${id}`;
/** What the detached recovery helper needs; it runs from a copy outside the app. */
export const HELPER_FILES = Object.freeze([
  'desktop-helper.js',
  'desktop-recovery.js',
  'desktop-helper-lock.js',
  'desktop-process.js',
  'runtime-health.js',
]);
/**
 * The helper waits a limited time for the app to exit. When it has ended before that, nothing else can end the handover:
 * record it as cancelled, then let the work go on. Until that is written the app can still exit, so the hold stays.
 * @param {object} options
 * @param {{id: string, stateDir: string, intakePausedAt?: number}} options.record
 * @param {() => Promise<void>} options.release
 * @param {number} [options.retryMs]
 * @returns {Promise<boolean>} whether this call ended the handover
 */
export async function cancelAbandonedHandover({ record, release, retryMs }) {
  let abandoned = false;
  await untilRecorded(() => {
    let current = readHandover(record.stateDir);
    // A failed attempt can still have written the phase.
    let open = ['draining', 'stop_desktop', ...(abandoned ? ['cancelled'] : [])];
    abandoned = current?.id === record.id && open.includes(current.phase);
    if (abandoned) recordCancelled(current, 'The desktop app did not exit in time.');
  }, {
    label: `[desktop-handover] ${record.id} cancelled`,
    retryMs,
  });
  if (abandoned) await release();
  return abandoned;
}

/** @param {import('./desktop-recovery.js').DesktopHandover} record @param {string} reason */
function recordCancelled(record, reason) {
  writeDurable(handoverFile(record.stateDir), {
    ...record,
    phase: 'cancelled',
    reason,
    updatedAt: Date.now(),
    intakePauseMs: record.intakePausedAt ? Date.now() - record.intakePausedAt : 0,
  });
  removeIncoming(record.incomingBundle);
}

/** Remove the copy of the new app beside the installed one. Nothing uses it after a handover that replaced nothing. */
function removeIncoming(bundle) {
  if (!bundle || !path.basename(bundle).startsWith('.incoming-')) return;
  try {
    fsSync.rmSync(bundle, { recursive: true, force: true });
  } catch (error) {
    console.warn('[desktop-handover] the copy of the new app stays:', error.message);
  }
}

/**
 * Remove the copies of a new app that a backend left when it ended before it recorded a handover. Only ids this state gave
 * out count, because another installation can keep its app in the same folder. A copy that belongs to a switch stays.
 * @param {string} stateDir
 * @param {string} bundle the installed app
 */
function removeUnrecordedCopies(stateDir, bundle) {
  let folder = path.dirname(bundle);
  for (let name of fsSync.readdirSync(folder)) {
    let id = /^\.incoming-([a-f0-9-]{36})\.app$/.exec(name)?.[1];
    if (!id || !fsSync.existsSync(path.join(continuityDir(stateDir), 'desktop-handovers', id))) continue;
    if (['previous', 'failed'].some(kind => fsSync.existsSync(path.join(folder, `.${kind}-${id}.app`)))) continue;
    removeIncoming(path.join(folder, name));
  }
}

function commandLock(stateDir) {
  return tryFileLock(path.join(continuityDir(stateDir), 'desktop-command.lock'), { staleMs: 24 * 60 * 60_000 });
}

/**
 * The same for a backend that has started, while no handover is open or begins.
 * @param {{stateDir: string, bundle?: string}} options
 * @returns {boolean} whether it could look; a failure is named once and holds nothing else up
 */
export function removeAbandonedCopies({ stateDir, bundle = process.env.PORTAL_DESKTOP_BUNDLE }) {
  if (!bundle || process.env.PORTAL_DESKTOP_MANAGED !== '1') return true;
  let unlock = null;
  try {
    unlock = commandLock(stateDir);
    if (!unlock) return false;
    let record = readHandover(stateDir);
    if (record && !TERMINAL.has(record.phase)) return false;
    removeUnrecordedCopies(stateDir, bundle);
    return true;
  } catch (error) {
    nameOnce({ key: `copies ${error.message}`, text: `left copies of a new app were not looked for: ${error.message}` });
    return false;
  } finally {
    unlock?.();
  }
}

let lastNamed = null;
/** The backend checks again every few seconds: name a state once. */
function nameOnce(message) {
  if (message.key !== lastNamed) console.warn(`[desktop-handover] ${message.text}`);
  lastNamed = message.key;
}

/** What the helper leaves only after the switch was asked for. */
function switchArtifacts(record) {
  return [path.join(record.workDir, 'snapshot.json'), record.previousBundle, record.failedBundle]
    .filter(file => file && fsSync.existsSync(file));
}

/**
 * End a handover whose backend ended during the drain, whatever version runs now (a person can have installed another
 * one). The update replaced nothing: only that backend could ask for the switch, and the helper gives up when nobody
 * does. The lock of the helper keeps a waiting helper and the offline recovery out.
 * @param {{stateDir: string, own: {generation: number}}} options the running backend
 * @returns {boolean} whether this call ended the handover
 */
export function cancelInterruptedDrain({ stateDir, own }) {
  let interrupted = () => {
    let record = readHandover(stateDir);
    return record?.phase === 'draining' && record.stateDir === stateDir && own.generation > record.fromGeneration
      && record.previousProcess && ['gone', 'reused'].includes(processState(record.previousProcess)) ? record : null;
  };
  let record = interrupted();
  if (!record) return false;
  let [artifact] = switchArtifacts(record);
  if (artifact) {
    nameOnce({
      key: artifact,
      text: `${record.id} stays open: it is recorded as draining, but ${artifact} exists. See desktop/RECOVERY.md.`,
    });
    return false;
  }
  let { release, removed, holder } = takeHelperLock(record.workDir);
  if (removed) console.warn(`[desktop-handover] removed the lock of an ended helper: ${removed.text}`);
  if (!release) {
    if (holder?.state === 'unknown') {
      nameOnce({
        key: holder.file,
        text: `${record.id} stays open: the end of the helper is not proven: ${holder.text}. See desktop/RECOVERY.md.`,
      });
    }
    return false;
  }
  try {
    record = interrupted();
    if (record) recordCancelled({ ...record, interruptedDrainId: desktopDrainId(record.id) }, 'The backend ended during the drain.');
    return Boolean(record);
  } finally {
    release();
  }
}

const TERMINAL = new Set(['committed', 'rolled_back', 'cancelled']);

/**
 * @typedef {object} DesktopHandoverPlan
 * @property {import('./desktop-candidate.js').DesktopCandidate} candidate
 * @property {string} digest
 * @property {string} commit
 * @property {string} version
 * @property {number} generation
 * @property {string} previousCommit
 * @property {string} bundle
 */

function desktopOwner(stateDir) {
  let bundle = process.env.PORTAL_DESKTOP_BUNDLE;
  let pid = Number(process.env.PORTAL_DESKTOP_PID);
  let generation = readGeneration(stateDir);
  let identity = currentBuildIdentity();
  let recoveryHint = 'Restart the app from its bundle once; if this persists, reinstall the bundled Agent Portal.app.';
  if (!hasRecoverableBuild(identity)) {
    throw new Error(`The running build has no complete recovery copy. ${recoveryHint}`);
  }
  if (process.platform !== 'darwin' || process.env.PORTAL_DESKTOP_MANAGED !== '1'
    || !bundle || !path.isAbsolute(bundle) || !bundle.endsWith('.app')
    || !identity.releaseDir.startsWith(bundle + path.sep) || !process.execPath.startsWith(bundle + path.sep)
    || generation?.process?.pid !== process.pid || generation.commit !== identity.commit) {
    throw new Error('Installation needs the bundled Agent Portal.app started from its own bundle. '
      + 'Remove the portalDir, node or HARNESS_* overrides from harness.json or the environment, then restart the app.');
  }
  let desktopProcess = readProcessIdentity(pid);
  if (!desktopProcess || !Number.isSafeInteger(generation.generation)) {
    throw new Error('The desktop supervisor cannot be identified. Restart the app and try again.');
  }
  let release = JSON.parse(fsSync.readFileSync(path.join(identity.releaseDir, 'release.json'), 'utf8'));
  if (release.commit !== identity.commit ||
    !fsSync.existsSync(path.join(identity.releaseDir, 'index.js')) ||
    !fsSync.existsSync(path.join(bundle, 'Contents', 'Resources', 'runtime', 'node', 'bin', 'node'))) {
    throw new Error(`The running build has no complete recovery copy. ${recoveryHint}`);
  }
  let ledger = process.env.AGENT_POOL_LEDGER_DIR;
  if (ledger && !path.resolve(ledger).startsWith(path.resolve(stateDir) + path.sep)) {
    throw new Error('AGENT_POOL_LEDGER_DIR points outside the app state folder, so the recovery snapshot cannot '
      + 'include it. Unset it or move the ledger into the app state folder.');
  }
  let relative = path.relative(bundle, stateDir);
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
    throw new Error('The app state folder is inside the app bundle. Move the state folder outside Agent Portal.app.');
  }
  if (fsSync.realpathSync(stateDir) !== path.resolve(stateDir) || fsSync.realpathSync(bundle) !== bundle) {
    throw new Error('The app or its state folder is reached through a symlink. '
      + 'Open the app from its real location, such as /Applications.');
  }
  try {
    fsSync.accessSync(path.dirname(bundle), fsSync.constants.W_OK);
  } catch (error) {
    if (error?.code !== 'EACCES' && error?.code !== 'EPERM') throw error;
    throw new Error('The folder containing Agent Portal.app is not writable, so a rollback copy cannot be placed there. '
      + 'Move the app to a folder you can write to, such as Applications, and try again.');
  }
  return {
    bundle,
    desktopProcess,
    generation,
    identity,
  };
}

/**
 * Preview a verified candidate for this desktop and generation.
 * @param {{stateDir: string, digest: string}} options
 * @returns {Promise<DesktopHandoverPlan>}
 */
export async function planDesktopHandover({ stateDir, digest }) {
  let candidate = await verifyDesktopCandidate({ stateDir, digest });
  let owner = desktopOwner(stateDir);
  let active = readHandover(stateDir);
  if (active && !TERMINAL.has(active.phase)) throw new Error('A desktop handover is already in progress.');
  let plan = {
    candidate,
    digest,
    commit: candidate.commit,
    version: candidate.version,
    generation: owner.generation.generation,
    previousCommit: owner.generation.commit,
    bundle: owner.bundle,
  };
  previews.set(stateDir, plan);
  return plan;
}

/**
 * Recheck the approved preview, drain, and start the detached recovery helper.
 * The activation owner supplies its runtime dependencies and a deduplicated command ID.
 * @param {{stateDir: string, digest: string, commit: string, version: string, commandId: string,
 *   authorization?: import('../main-rights/update-authorization.js').RuntimeAuthorization|null,
 *   confirm?: () => void, onBegun?: () => void}} input `confirm` throws to refuse, right before the handover begins;
 *   `onBegun`: it has begun, and what fails from here on ends as the result of its record
 * @param {object} runtime
 * @param {ReturnType<typeof import('./drain.js').createRuntimeDrain>} runtime.drain
 * @param {{flush: () => void}} runtime.stateGraph
 * @param {string} runtime.projectRoot
 * @param {() => number|null} runtime.getPort
 * @param {() => void} [runtime.reportLast] delivers the result of the last handover, whose record this one replaces
 * @returns {Promise<import('./desktop-recovery.js').DesktopHandover>}
 */
export async function startDesktopHandover(input, runtime) {
  let { stateDir, digest, commit, version, commandId, authorization = null, confirm, onBegun } = input;
  let { drain, stateGraph, projectRoot, getPort, reportLast } = runtime;
  let port = getPort();
  if (!/^[a-f0-9-]{36}$/.test(commandId ?? '') || !drain?.drain || !stateGraph?.flush
    || !Number.isInteger(port) || port <= 0 || port > 65535 || !path.isAbsolute(projectRoot ?? '')) {
    throw new Error('Desktop activation is unavailable.');
  }
  let previous = readHandover(stateDir);
  if (previous?.id === commandId) {
    if (previous.digest !== digest || previous.commit !== commit || previous.version !== version) {
      throw new Error('Command ID was used for a different release.');
    }
    return previous;
  }
  let plan = previews.get(stateDir);
  let candidate = await verifyDesktopCandidate({ stateDir, digest });
  let owner = desktopOwner(stateDir);
  if (!plan || plan.digest !== digest || plan.commit !== commit || plan.version !== version
    || candidate.commit !== commit || candidate.version !== version
    || plan.generation !== owner.generation.generation || plan.previousCommit !== owner.generation.commit
    || plan.bundle !== owner.bundle) {
    throw desktopError('preview_stale', 'The desktop preview is stale.');
  }
  let unlock = commandLock(stateDir);
  if (!unlock) throw new Error('Another desktop command is in progress.');
  let workDir = path.join(continuityDir(stateDir), 'desktop-handovers', commandId);
  let sibling = name => path.join(path.dirname(owner.bundle), `.${name}-${commandId}.app`);
  let incomingBundle = sibling('incoming');
  let previousBundle = sibling('previous');
  let failedBundle = sibling('failed');
  let record;
  let copied = false;
  let held = false;
  let draining = false;
  let transferring = false;
  let drainId = desktopDrainId(commandId);
  async function releaseHold() {
    if (drain.active?.id === drainId && admissionHold()?.drainId === drainId) await drain.release();
    if (admissionHold()?.drainId === drainId) {
      clearAdmissionHold();
      resumeIntake();
    }
  }
  try {
    previous = readHandover(stateDir);
    if (previous && !TERMINAL.has(previous.phase)) throw new Error('A desktop handover is already in progress.');
    removeUnrecordedCopies(stateDir, owner.bundle);
    await fs.mkdir(workDir, { recursive: true, mode: 0o700 });
    if ([incomingBundle, previousBundle, failedBundle].some(file => fsSync.existsSync(file))) {
      throw new Error('Desktop recovery bundles already exist.');
    }
    copied = true;
    await exec('/usr/bin/ditto', [candidate.appPath, incomingBundle]);
    let bundleDigest = treeDigest(incomingBundle);
    await verifyDesktopCandidate({ stateDir, digest });
    if (bundleDigest !== treeDigest(candidate.appPath)) throw new Error('Copied desktop bundle differs.');
    let helper = path.join(workDir, 'desktop-helper.js');
    let node = path.join(workDir, 'node');
    for (let name of HELPER_FILES) await fs.copyFile(new URL(`./${name}`, import.meta.url), path.join(workDir, name));
    await fs.writeFile(path.join(workDir, 'package.json'), '{"type":"module"}', { mode: 0o600 });
    await fs.copyFile(process.execPath, node);
    await fs.chmod(node, 0o700);
    let current = desktopOwner(stateDir).generation;
    if (current.generation !== owner.generation.generation) throw new Error('The runtime changed.');
    record = {
      id: commandId,
      stateDir,
      workDir,
      bundle: owner.bundle,
      incomingBundle,
      previousBundle,
      failedBundle,
      desktopProcess: owner.desktopProcess,
      previousProcess: owner.generation.process,
      previousCommit: owner.generation.commit,
      previousVersion: owner.generation.version ?? null,
      previousAgentPool: owner.identity?.agentPool
        ? {
          version: owner.identity.agentPool.version ?? null,
          commit: owner.identity.agentPool.commit ?? null,
        }
        : null,
      previousSchema: owner.generation.stateSchema,
      previousDigest: treeDigest(owner.bundle),
      fromGeneration: owner.generation.generation,
      projectRoot,
      candidate,
      commit,
      version,
      digest,
      bundleDigest,
      port,
      healthTimeoutMs: 60_000,
      authorization,
      phase: 'draining',
    };
    if (admissionHold()) throw new Error('Another runtime drain already holds admission.');
    reportLast?.();
    confirm?.();
    record.updatedAt = Date.now();
    writeDurable(handoverFile(stateDir), record);
    draining = true;
    let drained = drain.drain({
      drainId,
      reason: 'An approved desktop update starts.',
      deadlineMs: DRAIN_DEADLINE_MS,
      generation: owner.generation.generation,
    });
    onBegun?.();
    let result = await drained;
    record.intakePausedAt = result.startedAt;
    held = true;
    if (result.outcome !== 'drained') {
      throw desktopError('drain_timeout', 'The runtime did not drain before the deadline.');
    }
    if (readGeneration(stateDir)?.generation !== record.fromGeneration) {
      throw new Error('The runtime restarted during the drain.');
    }
    stateGraph.flush();
    let log = await fs.open(path.join(workDir, 'helper.log'), 'a', 0o600);
    try {
      let child = spawn(node, [helper, stateDir, 'run'], {
        detached: true,
        stdio: ['ignore', log.fd, log.fd],
      });
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      child.once('exit', () => {
        if (!transferring) return;
        cancelAbandonedHandover({
          record,
          release: releaseHold,
        }).catch(error => console.error('[desktop-handover] the hold stays:', error.message));
      });
      child.unref();
      let ready = path.join(workDir, 'helper-ready');
      let deadline = Date.now() + 5_000;
      while (!fsSync.existsSync(ready) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (!fsSync.existsSync(ready)) throw new Error('The offline helper did not start.');
    } finally {
      await log.close();
    }
    record.phase = 'stop_desktop';
    record.updatedAt = Date.now();
    // A failed directory sync can still leave the stop phase visible to the helper.
    transferring = true;
    writeDurable(handoverFile(stateDir), record);
    previews.delete(stateDir);
    return record;
  } catch (error) {
    if (transferring) {
      throw new Error('Desktop stop durability is uncertain; the drain is held until the helper ends.', { cause: error });
    }
    if (held || draining) await releaseHold();
    if (copied) removeIncoming(incomingBundle);
    let current = record && readHandover(stateDir);
    if (current?.id === commandId && current.phase === 'draining') {
      // In the background: nobody acts on this phase, and the caller gets the error now.
      untilRecorded(() => recordCancelled(record, error.message), { label: `[desktop-handover] ${commandId} cancelled` });
    }
    throw error;
  } finally {
    unlock();
  }
}

/** @param {unknown} id */
function validHandoverId(id) {
  return typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id) ? id : null;
}

/**
 * Sanitized public summary of a desktop handover record (never includes paths or commands).
 * @param {any} record
 */
export function formatHandoverSummary(record) {
  if (!record) return null;
  let terminal = TERMINAL.has(record.phase);
  let failure = record.detail || record.reason || record.phase === 'rolled_back';
  let previousPool = record.previousAgentPool && typeof record.previousAgentPool === 'object'
    ? {
      version: validVersion(record.previousAgentPool.version),
      commit: validCommit(record.previousAgentPool.commit),
    }
    : null;
  return {
    id: validHandoverId(record.id),
    phase: record.phase,
    intakePausedAt: Number.isFinite(record.intakePausedAt) ? record.intakePausedAt : null,
    updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : null,
    intakePauseMs: Number.isFinite(record.intakePauseMs) ? record.intakePauseMs : null,
    outcome: terminal ? record.phase : null,
    failure: failure ? 'handover_failed' : null,
    candidate: (record.version || record.commit)
      ? {
        version: validVersion(record.version),
        commit: validCommit(record.commit),
      }
      : null,
    previous: (record.previousVersion || record.previousCommit || previousPool)
      ? {
        version: validVersion(record.previousVersion),
        commit: validCommit(record.previousCommit),
        ...(previousPool ? { agentPool: previousPool } : {}),
      }
      : null,
  };
}
