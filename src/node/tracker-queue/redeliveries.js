// The result re-delivery of each running tracker queue, by task source id. A board card that reconcile_delivered
// closes as delivered corrects its source row through the queue that owns the task's journal entry
// (tracker-queue.js redeliver), mirroring the scope amendment registry (amendments.js).

/** @type {Map<string, (args: {taskId: string, sessionId: string, output?: string|null}) => Promise<{ok: boolean, idempotent?: boolean, reason?: string}>>} */
const redeliveries = new Map();

/**
 * @param {string} sourceId
 * @param {(args: {taskId: string, sessionId: string, output?: string|null}) => Promise<{ok: boolean, idempotent?: boolean, reason?: string}>} redeliver
 */
export function registerRedelivery(sourceId, redeliver) {
  redeliveries.set(sourceId, redeliver);
}

/**
 * @param {string} sourceId
 */
export function unregisterRedelivery(sourceId) {
  redeliveries.delete(sourceId);
}

/**
 * @param {string|null|undefined} sourceId
 */
export function redeliveryFor(sourceId) {
  return sourceId ? redeliveries.get(sourceId) ?? null : null;
}
