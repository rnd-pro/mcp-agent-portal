export const REFUSAL_REASONS = Object.freeze({
  UNREGISTERED: 'unregistered',
  OUTSIDE_MANAGED_LAYOUT: 'outside_managed_layout',
  SYMLINK_ESCAPE: 'symlink_escape',
  KIND_NOT_QUARANTINABLE: 'kind_not_quarantinable',
  ORIGINAL_CHECKOUT: 'original_checkout',
  SHARED_CACHE: 'shared_cache',
  PINNED: 'pinned',
  ACTIVE_LEASE: 'active_lease',
  ACTIVE_PROCESS: 'active_process',
  HAS_DEPENDENTS: 'has_dependents',
  OWNERSHIP_UNCLEAR: 'ownership_unclear',
  STATUS_NOT_DONE: 'status_not_done',
  REPRODUCIBLE_READY_FOR_REVIEW: 'reproducible_ready_for_review',
  DURABLE_OUTCOME_UNVERIFIED: 'durable_outcome_unverified',
  CONTENT_UNKNOWN: 'content_unknown',
  UNPUBLISHED_WORK: 'unpublished_work',
});

// The artifacts folder holds the only copies of audited result files, so no cleanup takes anything from it.
export const QUARANTINABLE_KINDS = Object.freeze(['preview']);

/**
 * @typedef {{
 *   kind: 'worktree' | 'preview' | 'artifact' | 'cache',
 *   registered: boolean,
 *   managed: boolean,
 *   symlinkEscape: boolean,
 *   isOriginal: boolean,
 *   sharedCache: boolean,
 *   pinned: boolean,
 *   leaseActive: boolean,
 *   processActive: boolean,
 *   dependents: number,
 *   ownerId: string | null,
 *   expectedOwnerId: string,
 *   cardStatus: string | null,
 *   reproducibleReadyForReview: boolean,
 *   durableOutcomeVerified: boolean,
 *   contentUnknown: boolean,
 *   dirty: boolean,
 *   uniqueUnmergedCommits: number
 * }} CleanupCandidate
 */

// Ordered from the cheapest check to the most expensive. The first refusal wins, so the reason a
// candidate is kept is always its cheapest protection.
const RULES = [
  [candidate => !candidate.registered, REFUSAL_REASONS.UNREGISTERED],
  [candidate => !candidate.managed, REFUSAL_REASONS.OUTSIDE_MANAGED_LAYOUT],
  [candidate => candidate.symlinkEscape, REFUSAL_REASONS.SYMLINK_ESCAPE],
  [candidate => !QUARANTINABLE_KINDS.includes(candidate.kind), REFUSAL_REASONS.KIND_NOT_QUARANTINABLE],
  [candidate => candidate.isOriginal, REFUSAL_REASONS.ORIGINAL_CHECKOUT],
  [candidate => candidate.sharedCache, REFUSAL_REASONS.SHARED_CACHE],
  [candidate => candidate.pinned, REFUSAL_REASONS.PINNED],
  [candidate => candidate.leaseActive, REFUSAL_REASONS.ACTIVE_LEASE],
  [candidate => candidate.processActive, REFUSAL_REASONS.ACTIVE_PROCESS],
  [candidate => candidate.dependents > 0, REFUSAL_REASONS.HAS_DEPENDENTS],
  [
    candidate => !candidate.ownerId || candidate.ownerId !== candidate.expectedOwnerId,
    REFUSAL_REASONS.OWNERSHIP_UNCLEAR,
  ],
  [candidate => candidate.cardStatus !== 'done', REFUSAL_REASONS.STATUS_NOT_DONE],
  [candidate => candidate.reproducibleReadyForReview, REFUSAL_REASONS.REPRODUCIBLE_READY_FOR_REVIEW],
  [candidate => !candidate.durableOutcomeVerified, REFUSAL_REASONS.DURABLE_OUTCOME_UNVERIFIED],
  [candidate => candidate.contentUnknown, REFUSAL_REASONS.CONTENT_UNKNOWN],
  [candidate => candidate.dirty || candidate.uniqueUnmergedCommits > 0, REFUSAL_REASONS.UNPUBLISHED_WORK],
];

/**
 * @param {CleanupCandidate} candidate
 * @returns {{ decision: 'quarantine' | 'keep', reason: string | null }}
 */
export function decideCleanup(candidate) {
  let refusal = RULES.find(([refuses]) => refuses(candidate));
  if (!refusal) return { decision: 'quarantine', reason: null };
  return { decision: 'keep', reason: refusal[1] };
}
