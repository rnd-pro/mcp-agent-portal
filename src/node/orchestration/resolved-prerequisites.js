// A card whose automatic retries ended can wait for work on another card. Its delivery is new evidence of the board, so
// the card gets one turn. That turn starts after the delivery, so one delivery never lifts a later stop.

// An orchestrator can create a small prerequisite again and again.
export const MAX_PREREQUISITE_RESUMES = 3;

// The route of these stops needs an authorization, which no delivered card gives.
const ROUTE_STOPS = new Set([
  'route_refused',
  'route_stopped',
  'run_recovery',
]);
const FAILED = new Set([
  'rejected',
  'cancelled',
]);

/**
 * Whether a delivered prerequisite can answer a stop: a retry or return limit, or a missing permission that the
 * orchestrator reported. A stop by a person, an undecided turn, a restart limit, a root limit, a recovery and a refused
 * route keep their own way out.
 * @param {object|null|undefined} block
 * @returns {boolean}
 */
export function yieldsToPrerequisite(block) {
  if (!block) return false;
  return ['reengagement_cap', 'insufficient_permission'].includes(block.cause)
    || (Number(block.cap) > 0 && !ROUTE_STOPS.has(block.cause));
}

/**
 * The prerequisites that were delivered since a time. Empty when another one failed since.
 * @param {object} board the edges of the card are satisfied
 * @param {number} board.since
 * @param {{cardId: string, releaseWhen: string, onUpstreamFailure: string}[]} board.edges
 * @param {(cardId: string) => object|null|undefined} board.cardOf
 * @param {(card: object) => 'done'|'rejected'|null} board.closedAs
 * @param {(card: object) => boolean} board.isOpen also while work below a closed card is open
 * @param {(cardId: string) => number} board.linkedAt when the card was linked to it, 0 without a record
 * @returns {object[]}
 */
export function resolvedPrerequisites({
  since,
  edges,
  cardOf,
  closedAs,
  isOpen,
  linkedAt,
}) {
  let isFailed = upstream => closedAs(upstream) === 'rejected' || FAILED.has(upstream.metadata?.resolution?.status);
  let ended = edges.flatMap(edge => {
    let upstream = cardOf(edge.cardId);
    let at = Number(upstream?.metadata?.enteredColumnAt);
    return at > since && closedAs(upstream) ? [{ edge, upstream, at }] : [];
  });
  if (ended.some(({ edge, upstream }) => isFailed(upstream) && edge.onUpstreamFailure !== 'release')) return [];
  // A link to a card that was done already is no wait for it.
  return ended.filter(({ edge, upstream, at }) => edge.releaseWhen === 'card_done' && !isFailed(upstream)
    && !isOpen(upstream) && linkedAt(upstream.id) < at).map(({ upstream }) => upstream);
}
