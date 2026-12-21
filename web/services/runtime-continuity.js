import { requestJson } from '../common/http.js';

const CONTINUITY_ENDPOINT = '/api/runtime/continuity';
const DESKTOP_ENDPOINT = `${CONTINUITY_ENDPOINT}/desktop`;
const DESKTOP_UPDATE_CHANGED_EVENT = 'portal-desktop-update-changed';

/**
 * @typedef {{digest: string, commit: string, version: string, notes: string}} DesktopCandidate
 * @typedef {{previewId: string, candidate: DesktopCandidate,
 *   plan: {generation: number, previousCommit: string|null, snapshotId: string|null}}} DesktopPreview
 * @typedef {{digest: string, commit: string, version: string, previewId: string,
 *   snapshotId: string|null, commandId: string}} DesktopCommand
 * @typedef {{
 *   identity: {commit: string|null, version: string, stateSchema: number, generation: number|null},
 *   handover: {phase: string, outcome: string|null, failure: string|null, intakePausedAt?: number|null,
 *     updatedAt?: number|null, intakePauseMs?: number|null}|null,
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

/** @returns {Promise<object>} */
export function fetchRuntimeContinuity() {
  return requestJson(CONTINUITY_ENDPOINT, { headers: { Accept: 'application/json' } });
}

/** @returns {Promise<DesktopUpdateStatus>} */
export function fetchDesktopUpdateStatus() {
  return requestJson(DESKTOP_ENDPOINT, { headers: { Accept: 'application/json' } });
}

/** @returns {void} */
export function notifyDesktopUpdateChanged() {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(DESKTOP_UPDATE_CHANGED_EVENT));
}

/**
 * @param {() => void} listener
 * @returns {() => void}
 */
export function onDesktopUpdateChanged(listener) {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(DESKTOP_UPDATE_CHANGED_EVENT, listener);
  return () => window.removeEventListener(DESKTOP_UPDATE_CHANGED_EVENT, listener);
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
