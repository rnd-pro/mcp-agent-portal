import { requestJson } from '../common/http.js';

const CONTINUITY_ENDPOINT = '/api/runtime/continuity';
const DESKTOP_ENDPOINT = `${CONTINUITY_ENDPOINT}/desktop`;

/**
 * @typedef {{digest: string, commit: string, version: string, notes: string}} DesktopCandidate
 * @typedef {{previewId: string, candidate: DesktopCandidate,
 *   plan: {generation: number, previousCommit: string|null, snapshotId: string|null}}} DesktopPreview
 * @typedef {{digest: string, commit: string, version: string, previewId: string,
 *   snapshotId: string|null, commandId: string}} DesktopCommand
 */

/** @returns {Promise<object>} */
export function fetchRuntimeContinuity() {
  return requestJson(CONTINUITY_ENDPOINT, { headers: { Accept: 'application/json' } });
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
