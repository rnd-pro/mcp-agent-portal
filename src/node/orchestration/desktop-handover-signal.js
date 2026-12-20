import { MAIN_SCOPE } from './checkpoint-fold.js';
import { appendJournalEvent, journalEventId } from './orchestration-journal.js';
import { createOrchestratorInboxes } from './orchestrator-inbox.js';

const CHANNEL = 'desktop_handover';
const HANDOVER_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Publish a verified handover to MAIN's durable inbox. The journal and inbox can be
 * written separately because both writes use the same retained identity.
 * @param {object} stateGraph
 * @param {{id: string, phase: string}} handover
 * @returns {boolean} whether the inbox accepted a new signal
 */
export function signalDesktopHandover(stateGraph, handover) {
  if (typeof handover?.id !== 'string' || !HANDOVER_ID.test(handover.id)
    || !['committed', 'rolled_back'].includes(handover.phase)) {
    return false;
  }
  let id = journalEventId('handover', handover.id);
  let { event } = appendJournalEvent(stateGraph, {
    id,
    eventType: 'notification',
    boardId: null,
    cardId: null,
    reason: 'The desktop handover has ended. MAIN should review interrupted work.',
    records: [{ type: 'notification', channel: CHANNEL, handoverId: handover.id, outcome: handover.phase }],
    at: Date.now(),
    actor: 'runtime-continuity',
  }, 'runtime-continuity', { durable: true });
  let notification = event.sideEffects?.find(effect => effect.type === 'notification' && effect.channel === CHANNEL);
  if (notification?.handoverId !== handover.id || notification.outcome !== handover.phase) {
    throw new Error('The handover notification conflicts with its journal record.');
  }
  let inboxes = createOrchestratorInboxes({ stateGraph, source: 'runtime-continuity' });
  return inboxes.enqueue(MAIN_SCOPE, {
    id,
    type: 'notification',
    payload: { channel: CHANNEL, handoverId: handover.id, outcome: handover.phase, journalId: id },
  }, { durable: true, retainId: true }).queued;
}
