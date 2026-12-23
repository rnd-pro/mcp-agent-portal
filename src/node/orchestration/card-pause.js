// Who paused a card. A pause is a blocker whose text names its source, listed in the service-owned
// `metadata.pauseReasons`; several pauses can hold one card, and each is lifted only by its own source.
// A paused card holds its whole tree: no card below it starts work.
export const WORKFLOW_PAUSE_REASON = 'Paused by workflow control.';
export const OWNER_PAUSE_REASON = 'Paused by the owner.';
export const TRACKER_PAUSE_REASON = 'Paused in the tracker.';
export const REASSIGNED_PAUSE_REASON = 'Reassigned in the tracker; it continues only after a fresh claim.';

// The owner's own pauses: a card edit or a board resume never lifts them.
const OWNER_REASONS = new Set([
  OWNER_PAUSE_REASON,
  TRACKER_PAUSE_REASON,
  REASSIGNED_PAUSE_REASON,
]);

// Cards paused before `pauseReasons` existed are known by these texts.
const KNOWN_REASONS = new Set([
  ...OWNER_REASONS,
  WORKFLOW_PAUSE_REASON,
]);

/**
 * The pauses that hold a card itself.
 * @param {object|null|undefined} card
 * @returns {string[]}
 */
export function cardPauses(card) {
  let marked = card?.metadata?.pauseReasons ?? [];
  return (card?.blockers ?? []).filter(blocker => marked.includes(blocker) || KNOWN_REASONS.has(blocker));
}

/**
 * The pauses only the owner's side lifts.
 * @param {object|null|undefined} card
 * @returns {string[]}
 */
export function ownerPauses(card) {
  return cardPauses(card).filter(reason => OWNER_REASONS.has(reason));
}

/**
 * The pauses a resume leaves on a card. A workflow or board resume lifts every pause but the owner's.
 * @param {object} card
 * @param {string} reason the pause being lifted
 * @returns {string[]}
 */
export function pausesAfterResume(card, reason) {
  return reason === WORKFLOW_PAUSE_REASON ? ownerPauses(card) : cardPauses(card).filter(item => item !== reason);
}

function parentIdsOf(card) {
  return [
    card?.parentCardId,
    card?.metadata?.rootCardId,
  ].filter(Boolean);
}

/**
 * The nearest pause that holds a card: its own, or one on a card above it.
 * @param {object|null|undefined} card
 * @param {(cardId: string) => object|null|undefined} cardOf
 * @returns {{cardId: string, reason: string}|null}
 */
export function treePause(card, cardOf) {
  let seen = new Set();
  let level = [card];
  while (level.length) {
    let parents = [];
    for (let item of level) {
      if (!item || seen.has(item.id)) continue;
      if (item.id) seen.add(item.id);
      let [reason] = cardPauses(item);
      if (reason) {
        return {
          cardId: item.id,
          reason,
        };
      }
      parents.push(...parentIdsOf(item).map(cardOf));
    }
    level = parents;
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
 * Lift one pause from a card and the cards below it. A card another pause still holds stays paused.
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
    if (resumed.ok === false) throw new Error(resumed.reason ?? resumed.error ?? `Card ${card.id} was not resumed.`);
  }
  return service.getCard(cardId);
}
