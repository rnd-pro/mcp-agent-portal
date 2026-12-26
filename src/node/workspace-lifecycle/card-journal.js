// What the board recorded about cards that a card itself cannot say: when a person last wrote on it, that it was deleted, and
// where it was. The journal is read in one walk; each later event is added from its commit.
import { createPacer } from './sliced.js';

const COLLECTION = 'workflowTransitions';
const CARD_FIELD = /^(?:above|.*card_?ids?)$/i;
// The cards above the one an effect names.
const PLACES = {
  child_card_created: ({ parentCardId }) => [parentCardId],
  card_deleted: ({ rootCardId, above }) => [rootCardId, ...(Array.isArray(above) ? above : [null])],
};

const isId = value => typeof value === 'string' && value !== '';

/** Without a role nobody knows who wrote it, so it counts as a person's. */
export const isFromPerson = ({ kind, authorRole }) => !authorRole || authorRole === 'human' || kind === 'reply' && authorRole !== 'agent';

/** A time that is none counts as later than everything. */
export const timeOf = at => (Number.isFinite(at) && at > 0 ? at : Infinity);

function isWhole(event) {
  let effects = event?.sideEffects ?? [];
  return isId(event?.eventType) && (event.eventType !== 'comment' || isId(event.cardId)) && Array.isArray(effects)
    && effects.every(effect => effect && typeof effect === 'object'
      && (!Object.hasOwn(PLACES, effect.type) || [effect.cardId, ...PLACES[effect.type](effect)].every(isId)));
}

function cardsNamedIn(value, field = '') {
  if (isId(value)) return CARD_FIELD.test(field) ? [value] : [];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, part]) => cardsNamedIn(part, Array.isArray(value) ? field : key));
}

/**
 * @param {{get: (path: string) => any}} stateGraph
 */
export function createCardJournal(stateGraph) {
  /** @type {Map<string, number>} */
  let personTimes = new Map();
  /** @type {Map<string, Set<string>>} */
  let links = new Map();
  /** @type {Set<string>} */
  let deleted = new Set();
  /** @type {Set<string>} */
  let damaged = new Set();
  /** @type {Set<string>} */
  let nameless = new Set();

  function link(cardId, above) {
    if (!links.has(cardId)) links.set(cardId, new Set());
    for (let id of above) if (id && id !== cardId) links.get(cardId).add(id);
  }

  function addEvent(id, event) {
    if (!isWhole(event)) {
      let named = cardsNamedIn(event);
      for (let cardId of named) damaged.add(cardId);
      if (!named.length) nameless.add(id);
      return;
    }
    let { eventType, cardId, createdAt } = event;
    let effects = event.sideEffects ?? [];
    let comments = effects.filter(effect => effect.type === 'comment');
    if (eventType === 'comment' && (!comments.length || comments.some(isFromPerson))) {
      personTimes.set(cardId, Math.max(timeOf(createdAt), personTimes.get(cardId) ?? 0));
    }
    for (let effect of effects) {
      if (Object.hasOwn(PLACES, effect.type)) link(effect.cardId, PLACES[effect.type](effect));
      if (effect.type === 'card_deleted') deleted.add(effect.cardId);
    }
  }

  return {
    personTimes,
    /** the cards above a card, as recorded */
    links,
    deleted,
    /** cards a damaged event names */
    damaged,
    /** damaged events that name no card */
    nameless,
    async read() {
      let pace = createPacer();
      for (let { cardId, deletedCard } of Object.values(stateGraph.get('workflowRuns') ?? {})) {
        if (deletedCard) {
          deleted.add(cardId);
          link(cardId, [deletedCard.rootCardId, ...(deletedCard.above ?? [])]);
        }
        await pace();
      }
      for (let [id, event] of Object.entries(stateGraph.get(COLLECTION) ?? {})) {
        addEvent(id, event);
        await pace();
      }
    },
    /** @param {string} collection @param {string|undefined} id of a record that was just written */
    add(collection, id) {
      let events = collection === COLLECTION && id ? stateGraph.get(COLLECTION) : null;
      if (events && Object.hasOwn(events, id)) addEvent(id, events[id]);
    },
  };
}
