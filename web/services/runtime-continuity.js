import { requestJson } from '../common/http.js';

import { applyCardControl } from './workflow-card-controls.js';

const CONTINUITY_ENDPOINT = '/api/runtime/continuity';
const DESKTOP_ENDPOINT = `${CONTINUITY_ENDPOINT}/desktop`;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/i;

/**
 * @typedef {{source?: 'bundled'|'configured'|null, version: string|null, commit: string|null}} AgentPoolIdentity
 * @typedef {{digest: string, commit: string, version: string, notes: string}} DesktopCandidate
 * @typedef {{previewId: string, candidate: DesktopCandidate,
 *   plan: {generation: number, previousCommit: string|null, snapshotId: string|null}}} DesktopPreview
 * @typedef {{digest: string, commit: string, version: string, previewId: string,
 *   snapshotId: string|null, commandId: string}} DesktopCommand
 * @typedef {{
 *   identity: {commit: string|null, version: string|null, agentPool?: AgentPoolIdentity, stateSchema: number, generation: number|null},
 *   handover: {phase: string, outcome: string|null, failure: string|null, intakePausedAt?: number|null,
 *     updatedAt?: number|null, intakePauseMs?: number|null,
 *     candidate?: {version: string|null, commit: string|null}|null,
 *     previous?: {version: string|null, commit: string|null, agentPool?: {version: string|null, commit: string|null}}|null}|null,
 *   channel: string,
 *   managed: boolean,
 *   unmanagedReason: 'unsupported_platform'|'not_managed_bundle'|null,
 *   trusted: boolean,
 *   autoCheckEnabled: boolean,
 *   checking: boolean,
 *   checkedAt: number|null,
 *   offer: DesktopCandidate|null,
 *   error: 'rate_limited'|'check_failed'|null,
 *   rateLimitedUntil: number|null,
 * }} DesktopUpdateStatus
 */

function isFullCommit(sha) {
  return typeof sha === 'string' && COMMIT_PATTERN.test(sha) && !/^0{40}$/.test(sha);
}

/**
 * @param {string|null|undefined} sha
 * @param {string} [unknownLabel]
 * @returns {string}
 */
export function displayCommit(sha, unknownLabel = '-') {
  return isFullCommit(sha) ? sha : unknownLabel;
}

/**
 * @param {string|null|undefined} version
 * @param {string} [unknownLabel]
 * @returns {string}
 */
export function displayVersion(version, unknownLabel = '-') {
  let semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
  if (typeof version !== 'string' || version.length > 128) return unknownLabel;
  let match = semver.exec(version);
  return match && !match[4]?.split('.').some(part => /^0\d+$/.test(part)) ? version : unknownLabel;
}

/**
 * @param {{cardId: string, version: number, commit: string, snapshotId: string}} candidate
 * @returns {Promise<any>}
 */
export function activateRuntimeCandidate({ cardId, version, commit, snapshotId }) {
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new Error('The runtime candidate revision is unavailable. Refresh the candidate.');
  }
  if (!isFullCommit(commit)) {
    throw new Error('The runtime candidate commit is unavailable. Refresh the candidate.');
  }
  return applyCardControl({
    cardId,
    action: 'activate_runtime',
    commandId: globalThis.crypto.randomUUID(),
    expectedVersion: version,
    params: {
      candidateSha: commit,
      snapshotId,
    },
  });
}

/**
 * Format a handover's distinct candidate or previous build label relative to the active runtime.
 * Never labels the restored active commit as Previous after a rollback or cancellation.
 * @param {DesktopUpdateStatus['handover']|null|undefined} handover
 * @param {DesktopUpdateStatus['identity']|null|undefined} identity
 * @param {(key: string, params?: Record<string, any>) => string} translate
 * @returns {string|null}
 */
export function formatHandoverContext(handover, identity, translate) {
  if (!handover) return null;
  let unknown = translate('desktopRelease.unknownValue');
  if (handover.outcome === 'rolled_back' || handover.outcome === 'cancelled') {
    if (!handover.candidate?.commit && !handover.candidate?.version) return null;
    let key = handover.outcome === 'rolled_back'
      ? 'desktopRelease.rolledBackCandidate'
      : 'desktopRelease.cancelledCandidate';
    return translate(key, {
      version: displayVersion(handover.candidate.version, unknown),
      commit: displayCommit(handover.candidate.commit, unknown),
    });
  }
  if (handover.previous?.commit && handover.previous.commit !== identity?.commit) {
    return translate('desktopRelease.previousBuild', {
      version: displayVersion(handover.previous.version, unknown),
      commit: displayCommit(handover.previous.commit, unknown),
    });
  }
  return null;
}

/** @returns {Promise<object>} */
export function fetchRuntimeContinuity() {
  return requestJson(CONTINUITY_ENDPOINT, { headers: { Accept: 'application/json' } });
}

/** @returns {Promise<DesktopUpdateStatus>} */
export function fetchDesktopUpdateStatus() {
  return requestJson(DESKTOP_ENDPOINT, { headers: { Accept: 'application/json' } });
}

/**
 * @param {string} operation
 * @param {object} input
 * @returns {Promise<any>}
 */
function desktopRequest(operation, input) {
  return requestJson(`${DESKTOP_ENDPOINT}/${operation}`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export class DevelopmentRequestError extends Error {}

/**
 * @param {'discover'|'stage-development'} operation
 * @param {object} input
 * @returns {Promise<any>}
 */
async function developmentRequest(operation, input) {
  try {
    return await desktopRequest(operation, input);
  } catch {
    throw new DevelopmentRequestError(operation);
  }
}

/** @returns {Promise<{candidate: DesktopCandidate|null}>} */
export function discoverDevelopment() {
  return developmentRequest('discover', {});
}

/** @param {DesktopCandidate} candidate @returns {Promise<{candidate: DesktopCandidate}>} */
export function stageDevelopment({ version, commit, digest }) {
  return developmentRequest('stage-development', { version, commit, digest });
}

/**
 * @param {{source: string}} input
 * @returns {Promise<{candidate: DesktopCandidate}>}
 */
export function stageDesktopCandidate(input) {
  return desktopRequest('stage', input);
}

/**
 * @param {{digest: string}} input
 * @returns {Promise<DesktopPreview>}
 */
export function planDesktopHandover(input) {
  return desktopRequest('plan', input);
}

/**
 * @param {{previewId: string}} input
 * @returns {Promise<{ok: boolean}>}
 */
export function deferDesktopHandover(input) {
  return desktopRequest('defer', input);
}

/**
 * @param {{previewId: string, commandId: string}} input
 * @returns {Promise<{ok: boolean, id?: string, phase?: string,
 *   state?: 'not_started'|'failed'|'unknown', reason?: string}>}
 */
export function readDesktopCommand(input) {
  return desktopRequest('status', input);
}

/**
 * @param {DesktopCommand} input
 * @returns {Promise<{ok: boolean, id: string, phase: string}>}
 */
export function startDesktopHandover(input) {
  return desktopRequest('start', input);
}
