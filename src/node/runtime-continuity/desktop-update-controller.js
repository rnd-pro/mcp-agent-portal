// One desktop update at a time: the preview, the command and the handover state behind the owner's routes and MAIN's
// update right. Both use the same instance, so they can never run two handovers.
import { randomUUID } from 'node:crypto';

import { portalStateDir } from '../ops/portal-paths.js';
import { discoverDevelopment, stageDesktopCandidate } from './desktop-candidate.js';
import { desktopError, knownDesktopErrorCode } from './desktop-error-codes.js';
import { runtimeContinuity, runtimeIdentity } from './runtime-continuity.js';

/**
 * @typedef {{digest: string, commit: string, version: string, notes: string}} PublicCandidate
 * @typedef {{digest: string, commit: string, version: string}} CandidateSelection
 */

/**
 * @param {import('./desktop-candidate.js').DevelopmentOffer} candidate
 * @returns {PublicCandidate}
 */
function publicCandidate({ digest, commit, version, notes }) {
  return { digest, commit, version, notes };
}

function assertSelection({ version, digest, commit }) {
  if (typeof version !== 'string' || !version ||
    typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) ||
    typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit)) {
    throw new Error('A Development selection is required.');
  }
}

/**
 * @param {object} [deps] runtime functions (tests)
 * @param {() => any} [deps.continuity]
 * @param {() => {generation: number|null}} [deps.identity]
 * @param {() => string} [deps.stateDir]
 * @param {typeof discoverDevelopment} [deps.discoverCandidate]
 * @param {typeof stageDesktopCandidate} [deps.stageCandidate]
 */
export function createDesktopUpdateController({
  continuity = runtimeContinuity,
  identity = runtimeIdentity,
  stateDir = portalStateDir,
  discoverCandidate = discoverDevelopment,
  stageCandidate = stageDesktopCandidate,
} = {}) {
  let preview = null;
  let command = null;
  let planning = 0;
  let starting = false;
  let started = false;

  function assertIdle() {
    // An update the app never carried out ends in this process.
    if (started && continuity()?.desktopHandover?.()?.outcome === 'cancelled') started = false;
    if (starting || started) throw new Error('A desktop handover is already in progress.');
  }

  function dropPreview() {
    preview = null;
    planning++;
  }

  function activationOf() {
    let activation = continuity()?.activation;
    if (!activation?.desktopPlan || !activation?.desktopStart) {
      throw new Error('Desktop activation is unavailable in this runtime.');
    }
    return activation;
  }

  /**
   * The offered Development candidate. A look only: a pending preview of the owner stays valid.
   * @returns {Promise<PublicCandidate|null>}
   */
  async function check() {
    assertIdle();
    try {
      let monitor = continuity()?.desktopUpdates;
      let candidate = monitor ? await monitor.check({ force: true }) : await discoverCandidate(stateDir());
      return candidate ? publicCandidate(candidate) : null;
    } catch {
      // Never return signed redirect URLs, local paths or untrusted metadata.
      throw new Error('Development search incomplete. Check search limits, GitHub access and desktop trust settings.');
    }
  }

  async function discover() {
    assertIdle();
    dropPreview();
    return check();
  }

  /**
   * @param {CandidateSelection} selection
   * @returns {Promise<PublicCandidate|null>}
   */
  async function stageDevelopment(selection) {
    assertIdle();
    assertSelection(selection);
    dropPreview();
    try {
      let candidate = await discoverCandidate(stateDir(), selection);
      return candidate ? publicCandidate(candidate) : null;
    } catch (error) {
      if (knownDesktopErrorCode(error)) throw error;
      throw new Error('Development staging failed. Check for updates again.');
    }
  }

  /** @param {string} source @returns {Promise<PublicCandidate>} */
  async function stage(source) {
    assertIdle();
    dropPreview();
    return publicCandidate(await stageCandidate({ stateDir: stateDir(), source }));
  }

  /** @param {{previewId: string}} input */
  function defer({ previewId }) {
    activationOf();
    if (typeof previewId !== 'string' || command?.previewId === previewId) {
      throw desktopError('preview_stale', 'The preview is stale or already used.');
    }
    if (preview?.id === previewId) dropPreview();
    return { ok: true };
  }

  /** @param {{commandId: string, previewId: string}} input */
  async function status({ commandId, previewId }) {
    activationOf();
    if (command && command.id === commandId && command.previewId === previewId) {
      try {
        return await command.result;
      } catch (error) {
        return { ok: true, state: 'failed', reason: error.message, ...(knownDesktopErrorCode(error) ? { code: knownDesktopErrorCode(error) } : {}) };
      }
    }
    if (preview && preview.id === previewId) {
      dropPreview();
      return { ok: true, state: 'not_started' };
    }
    return { ok: true, state: 'unknown' };
  }

  /** @param {{digest: string}} input */
  async function plan({ digest }) {
    let activation = activationOf();
    assertIdle();
    let request = ++planning;
    preview = null;
    let generation = identity().generation;
    let planned = await activation.desktopPlan({ digest });
    if (request !== planning || starting || started || generation === null
      || generation !== identity().generation || planned.generation !== generation
      || planned.digest !== digest || planned.candidate?.digest !== planned.digest
      || planned.candidate.commit !== planned.commit || planned.candidate.version !== planned.version) {
      throw desktopError('preview_stale', 'The desktop preview is stale.');
    }
    preview = {
      id: randomUUID(),
      digest: planned.digest,
      commit: planned.commit,
      version: planned.version,
      generation,
      snapshotId: planned.snapshotId ?? null,
    };
    return {
      previewId: preview.id,
      candidate: publicCandidate(planned.candidate),
      plan: { generation, previousCommit: planned.previousCommit, snapshotId: preview.snapshotId },
    };
  }

  /**
   * @param {CandidateSelection & {previewId: string, commandId: string, snapshotId?: string|null}} input
   * @param {{authorization?: import('../main-rights/update-authorization.js').RuntimeAuthorization|null, confirm?: () => void,
   *   onBegun?: () => void}} [right] of MAIN, see startDesktopHandover; never part of the input, which an owner's request fills
   * @returns {Promise<{ok: true, id: string, phase: string}>}
   */
  async function start({ digest, commit, version, previewId, commandId, snapshotId = null }, { authorization = null, confirm, onBegun } = {}) {
    let activation = activationOf();
    if (typeof commandId !== 'string' || !/^[a-f0-9-]{36}$/.test(commandId)) {
      throw new Error('A command ID is required.');
    }
    let binding = JSON.stringify([digest, commit, version, previewId, snapshotId]);
    if (command?.id === commandId) {
      if (command.binding !== binding) throw new Error('Command ID was used for another request.');
      return command.result;
    }
    assertIdle();
    if (!preview || preview.id !== previewId || preview.digest !== digest || preview.commit !== commit
      || preview.version !== version || preview.snapshotId !== snapshotId
      || preview.generation !== identity().generation) throw desktopError('preview_stale', 'The preview is stale.');
    dropPreview();
    starting = true;
    let result = Promise.resolve().then(async () => {
      try {
        let record = await activation.desktopStart({ digest, commit, version, commandId, authorization, confirm, onBegun });
        if (!record?.id || record.ok === false || record.phase !== 'stop_desktop') {
          throw new Error(record?.reason || 'Desktop handover was not started.');
        }
        started = true;
        return { ok: true, id: record.id, phase: record.phase };
      } finally {
        starting = false;
      }
    });
    command = { id: commandId, previewId, binding, result };
    return result;
  }

  return {
    check,
    discover,
    stageDevelopment,
    stage,
    defer,
    status,
    plan,
    start,
  };
}

/** @typedef {ReturnType<typeof createDesktopUpdateController>} DesktopUpdateController */

/** The controller of this backend, shared by the owner's routes and MAIN's update right. */
export const desktopUpdates = createDesktopUpdateController();
