import { deriveWorkflowWaiting } from '../../src/iso/workflow-board.js';
import { isInternalOperationCard } from '../../src/iso/workflow-board-overview.js';

/**
 * @param {Record<string, any>} card
 * @param {Record<string, any>} [column]
 * @returns {boolean}
 */
export function approvalPending(card, column) {
  if (isInternalOperationCard(card)) return false;
  let action = column?.automation?.action;
  let waiting = deriveWorkflowWaiting(card, {
    inHumanLane: action === 'await_human' || card.lifecycle === 'awaiting_human'
      || card.metadata?.escalation?.status === 'open',
    inHoldColumn: action === 'publish' || Boolean(!card.columnId && card.metadata?.awaitingHuman?.stage),
    isTerminal: action === 'close' || card.lifecycle === 'completed',
    hasActiveRun: card.lifecycle === 'running',
  });
  return waiting?.waitClass === 'approval';
}
