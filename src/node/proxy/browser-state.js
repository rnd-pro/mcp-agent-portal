import { validKey } from '../../iso/portal-view.js';

const PRIVATE_ROOTS = new Set(['projectSeenReceipts', 'chatRunReceipts', 'observeDiagnostics']);

/**
 * @param {string} path
 * @returns {boolean}
 */
export function browserPath(path) {
  if (typeof path !== 'string') return false;
  let parts = path.split('/');
  return parts.every(validKey) && !PRIVATE_ROOTS.has(parts[0]);
}

/**
 * @param {Record<string, any>} graph
 * @returns {Record<string, any>}
 */
export function browserSnapshot(graph) {
  let snapshot = graph.getSnapshot();
  for (let root of PRIVATE_ROOTS) delete snapshot.state[root];
  return snapshot;
}

// The previous client checks a contiguous global version even on rollback.
// Advance the version without disclosing the receipt or skipping its revision.
/**
 * @param {number} v
 * @param {Record<string, any>[]} ops
 * @returns {Record<string, any>[]}
 */
export function browserOps(v, ops) {
  let visible = ops.filter(op => browserPath(op.path));
  return visible.length ? visible : [{ op: 'set', path: '_v', value: v }];
}
