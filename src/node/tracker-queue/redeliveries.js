/** @typedef {ReturnType<typeof import('./redeliver.js').createRedeliver>} Redeliver */
/** @type {Map<string, Redeliver>} */
let redeliveries = new Map();

/**
 * @param {string} sourceId
 * @param {Redeliver} redeliver
 * @returns {void}
 */
export function registerRedelivery(sourceId, redeliver) {
  redeliveries.set(sourceId, redeliver);
}

/**
 * @param {string} sourceId
 * @returns {void}
 */
export function unregisterRedelivery(sourceId) {
  redeliveries.delete(sourceId);
}

/**
 * @param {string|null|undefined} sourceId
 * @returns {Redeliver|null}
 */
export function redeliveryFor(sourceId) {
  return sourceId ? redeliveries.get(sourceId) ?? null : null;
}
