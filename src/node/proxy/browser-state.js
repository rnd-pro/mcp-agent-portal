import { validKey } from '../../iso/portal-view.js';
import { DISCUSSION_CARD_ID } from '../../iso/workflow-board.js';

const PRIVATE_ROOTS = new Set([
  'projectSeenReceipts',
  'chatRunReceipts',
  'observeDiagnostics',
  'improvementProposals',
  'improvementProposalCalls',
  'improvementProposalRows',
  'chatAccess',
]);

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
 * Whether a client may write these state operations directly. Registered projects change only through their own
 * routes, because a project record decides whose Team Memory context and standing permissions apply.
 * The board service owns the discussion card, so a raw write can neither change the card nor plant a run, lease or
 * queue entry for it.
 * @param {Record<string, any>[]} ops
 * @returns {boolean}
 */
export function browserWritable(ops) {
  return ops.every((op) => {
    if (!browserPath(op?.path)) return false;
    let parts = op.path.split('/');
    if (parts[0] === 'projects') return false;
    if (!parts[0].startsWith('workflow')) return true;
    if (op.path === 'workflowCards' || parts.includes(DISCUSSION_CARD_ID)) return false;
    return !JSON.stringify(op.value ?? null).includes(`"${DISCUSSION_CARD_ID}"`);
  });
}

/**
 * Live view of the state: serialize it in the same synchronous step, never change or keep it.
 * @param {{ viewWithout: (roots: Iterable<string>) => { state: object, v: number } }} graph
 * @returns {{ state: object, v: number }}
 */
export function browserSnapshot(graph) {
  return graph.viewWithout(PRIVATE_ROOTS);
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
