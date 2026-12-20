import { privateSessionField } from '../../../packages/agent-pool-mcp/src/tools/session-fields.js';

export { privateSessionField };

/**
 * Strip provider handles before adding the Portal-issued session identity.
 * @param {any} value
 * @returns {any}
 */
export function publicHistory(value) {
  if (Array.isArray(value)) return value.map(publicHistory);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([field]) => !privateSessionField(field))
    .map(([field, item]) => [field, publicHistory(item)]));
}
