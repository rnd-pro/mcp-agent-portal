// Who acts on a card that nothing starts again. A stop goes once to the level that ordered the work: the open card above.
// When the turn there ends and the stop stands, the card above counts as stopped itself and its level is told. Where no
// card is above, the owner is asked once.
import { sentence } from '../run-answer-turns.js';
import { restartCapAdvice, RESTART_CAP } from '../workflow-card-ordering.js';

// The run limit of a task holds every card of its tree, and its own question asks the owner.
const TREE_LIMIT = 'root_convergence';

/**
 * @typedef {object} Stop
 * @property {string} key names the stop: the same one is reported or asked once
 * @property {string} detail who has to act and on what
 * @property {number} at
 * @property {object} [block] the card's own block
 */

// Earlier versions did not record who ended a card. There, only a prerequisite rule cancelled one without a person.
export function isEndedByPerson({ metadata, dependsOn }) {
  let { status, byPerson } = metadata?.resolution ?? {};
  return byPerson ?? (status === 'completed'
    || (status === 'cancelled' && !dependsOn?.some(edge => edge.onUpstreamFailure === 'cancel_self')));
}

/**
 * @param {object} board
 * @param {(cardId: string) => object|null|undefined} board.cardOf
 * @param {(card: object) => 'done'|'rejected'|null} board.closedAs
 * @param {(card: object) => {at: number, stops: Array<{title: string, reason: string}>}|null} board.childRest
 */
export function createStopLadder({ cardOf, closedAs, childRest }) {
  /**
   * @param {object} card
   * @returns {Stop|null}
   */
  function stopOf(card) {
    let block = card.metadata?.orchestratorBlock;
    if (block) {
      return block.cause === TREE_LIMIT ? null : {
        key: `${block.cause}:${block.at}`,
        detail: block.cause === RESTART_CAP ? `${sentence(block.detail)} ${restartCapAdvice(card.id)}` : block.detail,
        at: Number(block.at),
        block,
      };
    }
    let rest = childRest(card);
    return rest?.stops.length ? {
      key: `below:${rest.at}:${rest.stops.map(stop => stop.title).join('|')}`,
      detail: `Nothing below it can go on by itself. ${rest.stops.map(stop => `"${stop.title}": ${sentence(stop.reason.replace(/\.+$/, ''))}`).join(' ')}`,
      at: rest.at,
    } : null;
  }

  /**
   * The nearest open card above, whose orchestrator ordered the work, or null: then the owner decides.
   * @param {object} card
   * @returns {object|null}
   */
  function levelAbove(card) {
    let seen = new Set([card.id]);
    let parent = card.parentCardId ? cardOf(card.parentCardId) : null;
    while (parent && closedAs(parent) && !seen.has(parent.id)) {
      seen.add(parent.id);
      parent = parent.parentCardId ? cardOf(parent.parentCardId) : null;
    }
    return parent && !closedAs(parent) && !seen.has(parent.id) ? parent : null;
  }

  /**
   * Whether a person ended the tracker task a card belongs to: accepted or cancelled. Nobody asks or works for the card any
   * more, unless a person wrote on it since. A task card that the board closed, after a split or a policy, ends nothing.
   * @param {object} card
   * @returns {boolean}
   */
  function isTaskOver(card) {
    let seen = new Set([card.id]);
    let parent = card.parentCardId ? cardOf(card.parentCardId) : null;
    while (parent && !seen.has(parent.id)) {
      let { tracker, resolution } = parent.metadata ?? {};
      let ended = tracker && closedAs(parent) && isEndedByPerson(parent);
      if (ended && !(card.metadata?.humanAnswer?.at > resolution.at)) return true;
      seen.add(parent.id);
      parent = parent.parentCardId ? cardOf(parent.parentCardId) : null;
    }
    return false;
  }

  return {
    isTaskOver,
    levelAbove,
    stopOf,
  };
}
