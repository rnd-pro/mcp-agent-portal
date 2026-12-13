// The scope amendment path of each running tracker queue, by task source id: the owner controls reach a
// tracker task's row through the queue that claimed it (tracker-amendment.js), never directly.

/** @type {Map<string, (args: {taskId: string, patch: object, expectedFingerprint?: string|null}) => Promise<import('./tracker-amendment.js').AmendmentResult>>} */
const amendments = new Map();

/**
 * @param {string} sourceId
 * @param {(args: {taskId: string, patch: object, expectedFingerprint?: string|null}) => Promise<import('./tracker-amendment.js').AmendmentResult>} amend
 */
export function registerAmendment(sourceId, amend) {
  amendments.set(sourceId, amend);
}

/**
 * @param {string} sourceId
 */
export function unregisterAmendment(sourceId) {
  amendments.delete(sourceId);
}

/**
 * @param {string|null|undefined} sourceId
 */
export function amendmentFor(sourceId) {
  return sourceId ? amendments.get(sourceId) ?? null : null;
}
