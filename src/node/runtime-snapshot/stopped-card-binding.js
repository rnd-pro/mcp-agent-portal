// The cards that stopped with nothing to continue them, as the board pass recorded them on the card (recordStops).
import { existingStateGraph } from '../state-graph.js';

/**
 * @returns {Array<{cardId: string, projectId: string|null, since: number, reason: string}>}
 */
export function stoppedCardsOf() {
  let stateGraph = existingStateGraph();
  if (!stateGraph) throw new Error('no state graph in this process');
  return Object.values(stateGraph.get('workflowCards') ?? {})
    .filter(card => card?.metadata?.stoppedSince)
    .map(card => ({
      cardId: card.id,
      projectId: card.projectId ?? null,
      since: card.metadata.stoppedSince.at,
      reason: card.metadata.stoppedSince.reason,
    }));
}
