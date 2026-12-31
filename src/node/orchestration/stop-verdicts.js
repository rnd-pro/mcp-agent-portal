// Which cards of one liveness audit can go on, and which stop a waiting card names. A card goes on by its own proof, because
// a person starts it, or through its prerequisites. The set of these cards grows until nothing changes, so every card is
// judged once, the order does not matter, and a circle of cards that only wait for each other stays outside.

/**
 * @typedef {import('./main-results.js').Progress} Progress
 *
 * A prerequisite that is not released: a card, or a `Progress` with a title when the card is missing or waits in turn.
 * @typedef {any} Upstream
 *
 * @typedef {object} StoppedUpstream
 * @property {string} id the prerequisite where the wait ends
 * @property {string} cause why it cannot go on
 * @property {string} reason the wait of the asking card as text
 */

/**
 * The verdicts of one audit. They hold as long as no card changes.
 * @param {object} board
 * @param {(card: object) => Progress} board.progressOf the proof of the card itself
 * @param {(card: object, progressOf: (card: object) => Progress) => Progress} board.progressWith also of the work it depends on
 * @param {(card: object) => Upstream[]|null} board.upstreamOf null when the board of the card no longer exists
 * @param {(card: object) => string|null} board.closedAs
 * @param {(card: object, waiter: object) => string} board.closedReason why a closed card does not release the waiting one
 * @param {(card: object) => boolean} board.restsForPerson
 */
export function createStopVerdicts({ progressOf, progressWith, upstreamOf, closedAs, closedReason, restsForPerson }) {
  /** @param {(card: object) => any} read */
  let once = read => {
    let known = new Map();
    return card => {
      if (!known.has(card.id)) known.set(card.id, read(card));
      return known.get(card.id);
    };
  };
  let own = once(progressOf);
  let progress = once(card => progressWith(card, own));
  let upstream = once(upstreamOf);
  /** @type {Map<string, boolean>} */
  let goesOn = new Map();

  let isStopped = item => !item.id || Boolean(closedAs(item)) || goesOn.get(item.id) === false;

  // The answer of a card without its prerequisites, or null when they decide.
  function ownVerdict(card) {
    if (closedAs(card)) return false;
    if (progress(card).proof) return true;
    if (own(card).stopped || !upstream(card)) return false;
    return upstream(card).length ? null : restsForPerson(card);
  }

  // Judges the given cards and everything they wait for. The cards already judged were judged with all they wait for.
  function judge(cards) {
    let waiting = [];
    let queue = cards.filter(card => !goesOn.has(card.id));
    for (let card of queue) {
      if (goesOn.has(card.id)) continue;
      let verdict = ownVerdict(card);
      goesOn.set(card.id, verdict === true);
      if (verdict !== null) continue;
      waiting.push(card);
      queue.push(...upstream(card).filter(item => item.id));
    }
    // The last found cards are the deepest ones, so a chain needs one round.
    waiting.reverse();
    for (let grew = true; grew;) {
      grew = false;
      for (let card of waiting) {
        if (goesOn.get(card.id) || stoppedOf(card).length) continue;
        goesOn.set(card.id, true);
        grew = true;
      }
    }
  }

  // The prerequisites that keep a card from its release. A join policy needs only one that goes on.
  function stoppedOf(card) {
    let open = upstream(card) ?? [];
    let stopped = open.filter(isStopped);
    return card.metadata?.joinPolicy && stopped.length < open.length ? [] : stopped;
  }

  /**
   * The stop a card waits for, itself or through its prerequisites, or null.
   * @param {object} card a card without proof of its own or below it
   * @returns {StoppedUpstream|null}
   */
  function stoppedUpstream(card) {
    judge((upstream(card) ?? []).filter(item => item.id));
    let [first] = stoppedOf(card);
    if (!first) return null;
    let seen = new Set([card.id]);
    let waiter = card;
    let root = card;
    for (let next = first; next; [next] = root.id && ownVerdict(root) === null ? stoppedOf(root) : []) {
      waiter = root;
      root = next;
      if (root.circle || seen.has(root.id)) {
        return {
          id: first.id ?? first.cardId,
          cause: 'circle',
          reason: `It waits for "${first.title}" in a circle of cards that wait for each other.`,
        };
      }
      seen.add(root.id);
    }
    let cause = !root.id ? root.reason : closedAs(root) ? closedReason(root, waiter) : progress(root).reason;
    return {
      id: root.id ?? root.cardId,
      cause,
      reason: `It waits for "${root.title}", which cannot go on: ${cause}`,
    };
  }

  return {
    own,
    progress,
    stoppedUpstream,
  };
}
