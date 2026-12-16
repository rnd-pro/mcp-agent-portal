// A card that closes drops its queued admission in the same commit as the close, so no admission pass
// can run it afterwards. The admission pass also discards the entry of a card closed before it reached it.

/**
 * @param {{get: (path: string) => any}} stateGraph
 * @param {string} cardId
 * @returns {{op: 'delete', path: string}[]} the delete operations of the card's queued admissions
 */
export function queueEntryDropOps(stateGraph, cardId) {
  return Object.values(stateGraph.get('workflowQueueEntries') ?? {})
    .filter(entry => entry.cardId === cardId)
    .map(entry => ({ op: 'delete', path: `workflowQueueEntries/${entry.admissionId}` }));
}
