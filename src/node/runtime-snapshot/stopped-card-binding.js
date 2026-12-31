// The cards that stopped with nothing to continue them, as the board pass recorded them on the card (recordStops).
import { classifyWorkflowGraph } from '../../iso/workflow-board.js';
import { existingStateGraph } from '../state-graph.js';
import { RUNNING_RUN_STATUSES } from '../workflow-run-liveness.js';

// The record is up to one board pass old: a card that closed, runs or has its place in the queue since then goes on.
function isStopped(card, stateGraph, running, queue) {
  if (!card?.metadata?.stoppedSince || running.has(card.id)) return false;
  let board = stateGraph.get(`workflowBoards/${card.boardId}`);
  if (board?.archived || board && classifyWorkflowGraph(board).isTerminal(card.columnId)) return false;
  let entry = queue.find(item => item.cardId === card.id);
  return !entry || Boolean(card.blockers?.length) || entry.capacityWait?.reason === 'file_claims';
}

/**
 * @returns {Array<{cardId: string, projectId: string|null, since: number, reason: string}>}
 */
export function stoppedCardsOf() {
  let stateGraph = existingStateGraph();
  if (!stateGraph) throw new Error('no state graph in this process');
  let running = new Set(Object.values(stateGraph.get('workflowRuns') ?? {})
    .filter(run => RUNNING_RUN_STATUSES.has(run?.status)).map(run => run.cardId));
  let queue = Object.values(stateGraph.get('workflowQueueEntries') ?? {});
  return Object.values(stateGraph.get('workflowCards') ?? {})
    .filter(card => isStopped(card, stateGraph, running, queue))
    .map(card => ({
      cardId: card.id,
      projectId: card.projectId ?? null,
      since: card.metadata.stoppedSince.at,
      reason: card.metadata.stoppedSince.reason,
    }));
}
