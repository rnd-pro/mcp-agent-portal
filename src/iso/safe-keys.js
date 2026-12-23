const PROTOTYPE_KEYS = ['__proto__', 'constructor', 'prototype'];

/**
 * A copy of caller input without the keys that can reach an object's prototype, at every depth. JSON.parse
 * keeps `__proto__` as an own key, and a later `target[key] = value` turns it into inherited fields.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function withoutPrototypeKeys(value) {
  if (Array.isArray(value)) return /** @type {T} */ (value.map(withoutPrototypeKeys));
  if (!value || typeof value !== 'object') return value;
  return /** @type {T} */ (Object.fromEntries(Object.entries(value)
    .filter(([key]) => !PROTOTYPE_KEYS.includes(key))
    .map(([key, item]) => [key, withoutPrototypeKeys(item)])));
}

/**
 * Whether an id names one record: used in a `collection/id` state path, a slash would address a field inside
 * another record.
 *
 * @param {string} id
 * @returns {boolean}
 */
export function isRecordId(id) {
  return !id.includes('/') && !PROTOTYPE_KEYS.includes(id);
}
