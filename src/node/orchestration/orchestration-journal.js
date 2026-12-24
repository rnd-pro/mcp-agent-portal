// The orchestration journal is the board's own event log (`workflowTransitions`). MAIN writes its intake,
// decision, dependency and delivery records there as board events of the task's card, with the record in
// a typed side effect, so one ordered history serves the board views, the checkpoints and their rebuild.
import crypto from 'node:crypto';

import { normalizeWorkflowTransitionEvent } from '../../iso/workflow-board.js';

const COLLECTION = 'workflowTransitions';

/**
 * Journal events in their stable order: time, then id.
 * @param {object} stateGraph
 * @returns {object[]}
 */
export function journalEvents(stateGraph) {
  return Object.values(stateGraph.get(COLLECTION) ?? {})
    .sort((a, b) => (a.createdAt - b.createdAt) || String(a.id).localeCompare(String(b.id)));
}

/**
 * @param {object} stateGraph
 * @param {string} id
 * @returns {object|null}
 */
export function journalEvent(stateGraph, id) {
  return stateGraph.get(`${COLLECTION}/${id}`) ?? null;
}

/**
 * The typed records an event carries (its side effects of one type).
 * @param {object} event
 * @param {string} type
 * @returns {object[]}
 */
export function eventRecords(event, type) {
  return (event?.sideEffects ?? []).filter(effect => effect?.type === type);
}

/**
 * A deterministic journal id for a logical record, so a retried or repeated write is the same event.
 * @param {string} prefix
 * @param {string} identity
 * @returns {string}
 */
export function journalEventId(prefix, identity) {
  return `${prefix}-${crypto.createHash('sha256').update(identity).digest('hex').slice(0, 20)}`;
}

/**
 * Append a MAIN record to the journal once: an event with the same id is kept as it is.
 * @param {object} stateGraph
 * @param {object} input
 * @param {string} input.id deterministic id (journalEventId)
 * @param {string} input.eventType intake, decision, dependency, delivery or caller action
 * @param {string} [input.status] workflow transition status; accepted by default
 * @param {string|null} input.boardId
 * @param {string|null} input.cardId
 * @param {string} input.reason
 * @param {object[]} input.records typed records (side effects)
 * @param {number} input.at
 * @param {string} [input.actor]
 * @param {string} [source]
 * @param {{durable?: boolean}} [options]
 * @returns {{event: object, created: boolean}}
 */
export function appendJournalEvent(stateGraph, input, source = 'orchestration', options = {}) {
  let existing = stateGraph.get(`${COLLECTION}/${input.id}`);
  if (existing) {
    return {
      event: existing,
      created: false,
    };
  }
  let event = normalizeWorkflowTransitionEvent({
    eventType: input.eventType,
    boardId: input.boardId,
    cardId: input.cardId,
    actor: input.actor ?? 'main',
    mode: 'auto',
    reason: input.reason,
    status: input.status ?? 'accepted',
    sideEffects: input.records,
    createdAt: input.at,
  }, {
    id: input.id,
    now: input.at,
  });
  stateGraph.commit([
    {
      op: 'set',
      path: `${COLLECTION}/${event.id}`,
      value: event,
    },
  ], source, options);
  return {
    event,
    created: true,
  };
}
