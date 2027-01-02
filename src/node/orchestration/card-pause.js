import { cardPauses } from '../../iso/workflow-card-facts.js';
export {
  cardPauses,
  OWNER_PAUSE_REASON,
  ownerPauses,
  pausesAfterResume,
  REASSIGNED_PAUSE_REASON,
  TRACKER_PAUSE_REASON,
  WORKFLOW_PAUSE_REASON,
} from '../../iso/workflow-card-facts.js';

function parentIdsOf(card) {
  return [
    card?.parentCardId,
    card?.metadata?.rootCardId,
  ].filter(Boolean);
}

/**
 * A card and the cards above it, nearest first.
 * @param {object|null|undefined} card
 * @param {(cardId: string) => object|null|undefined} cardOf
 * @returns {Generator<object>}
 */
export function* cardLine(card, cardOf) {
  let seen = new Set();
  let level = [card];
  while (level.length) {
    let parents = [];
    for (let item of level) {
      if (!item || seen.has(item.id)) continue;
      if (item.id) seen.add(item.id);
      yield item;
      parents.push(...parentIdsOf(item).map(cardOf));
    }
    level = parents;
  }
}

/**
 * The nearest pause that holds a card: its own, or one on a card above it.
 * @param {object|null|undefined} card
 * @param {(cardId: string) => object|null|undefined} cardOf
 * @returns {{cardId: string, reason: string}|null}
 */
export function treePause(card, cardOf) {
  for (let item of cardLine(card, cardOf)) {
    let [reason] = cardPauses(item);
    if (reason) {
      return {
        cardId: item.id,
        reason,
      };
    }
  }
  return null;
}

/**
 * Every card below a card, at any depth.
 * @param {string} cardId
 * @param {object[]} cards
 * @returns {object[]}
 */
export function cardsBelow(cardId, cards) {
  let found = new Set([cardId]);
  let below = [];
  for (let added = true; added;) {
    added = false;
    for (let card of cards) {
      if (found.has(card.id) || !parentIdsOf(card).some(id => found.has(id))) continue;
      found.add(card.id);
      below.push(card);
      added = true;
    }
  }
  return below;
}

/**
 * Pause a card and every open card below it for one reason. The card itself is first, so nothing new starts below
 * it while the running stages are asked to suspend. Repeating it changes nothing.
 * @param {object} service the workflow board service
 * @param {string} cardId
 * @param {string} reason
 * @param {object} context
 */
export async function pauseTree(service, cardId, reason, context) {
  let pause = async id => {
    let paused = await service.controlWorkItem({
      cardId: id,
      action: 'pause',
      reason,
    }, context);
    if (paused.ok === false) throw new Error(paused.reason ?? paused.error ?? `Card ${id} was not paused.`);
  };
  await pause(cardId);
  for (let card of service.cardsBelow(cardId, { open: true })) {
    if (!cardPauses(card).includes(reason)) await pause(card.id);
  }
}

/**
 * Lift one pause from a card and the cards below it. A card another pause still holds stays paused, and so does a part
 * that is over.
 * @param {object} service the workflow board service
 * @param {string} cardId
 * @param {string} reason
 * @param {object} context
 * @returns {object} the card
 */
export function resumeTree(service, cardId, reason, context) {
  for (let card of [service.getCard(cardId), ...service.cardsBelow(cardId)]) {
    if (!cardPauses(card).includes(reason)) continue;
    let resumed = service.resumeWorkItem({
      cardId: card.id,
      reason,
    }, context);
    if (resumed.ok === false && resumed.reason !== 'card_closed') throw new Error(resumed.reason ?? resumed.error ?? `Card ${card.id} was not resumed.`);
  }
  return service.getCard(cardId);
}
