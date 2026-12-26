// The orchestrator of a board simulation. The board moves no card on an outcome, so a turn on a card resting
// outside the orchestrate column decides here and moves it explicitly, as the project orchestrator does.
import { hasActiveEscalation } from '../../../src/iso/workflow-board.js';
import { agentPrincipal } from '../../../src/node/server/principal.js';

/**
 * @param {object} service
 * @param {object} sg
 * @param {string} taskId
 * @returns {Promise<string|null>} the final text of the deciding turn, or null when the task is stage work
 */
export async function decideTurn(service, sg, taskId, nextOutcome = 'exec_ok') {
  let run = Object.values(sg.get('workflowRuns') ?? {}).find(item => item.taskIds?.includes(taskId));
  if (run?.roleRouting?.stage !== 'orchestrate') return null;
  let card = service.getCard(run.cardId);
  // Interrupted and blocked turns are scripted directly. Other plans request their executor.
  let isScripted = ['exec_block_human', 'exec_block_decision', 'exec_lost'].includes(nextOutcome);
  if (card.columnId === 'ready' && !card.recoveryFlags.includes('needs_resume') && !isScripted) {
    if (run.stageProtocol === 'tool') {
      let result = service.requestWorkflowStage({
        cardId: card.id, runId: run.id, stage: 'execute', plan: 'Implement the task.',
      }, {
        principal: agentPrincipal({ slug: run.roleRouting.agent }), verifiedTaskId: taskId,
      });
      if (!result.ok) throw new Error('Stage request refused: ' + result.reason);
      return 'Implement the task.\nWORKFLOW_RESULT: completed';
    }
    return 'Implement the task.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute';
  }
  // A turn re-picking an interrupted run does the work itself.
  if ((card.columnId === 'ready' && isScripted) || !card.metadata?.orchestratorTurn || card.recoveryFlags.includes('needs_resume')) return null;
  if (card.metadata.commitDecisionPending) {
    let decided = await service.commitCardForCard({
      cardId: card.id,
      decision: 'no_commit',
      reason: 'The simulated work has no commit.',
    });
    if (!decided.ok) throw new Error(decided.reason ?? decided.error);
  } else {
    let toColumnId = card.columnId === 'quality-audit' || hasActiveEscalation(card) ? 'ready' : 'quality-audit';
    let moved = await service.requestWorkflowTransition({
      cardId: card.id,
      toColumnId,
      reason: 'The simulated orchestrator decides the next stage.',
    }, {
      principal: agentPrincipal({ slug: run.leaseOwner }),
      verifiedTaskId: taskId,
    });
    if (moved.status !== 'accepted') {
      throw new Error(`The orchestrator could not move ${card.id} from ${card.columnId} to ${toColumnId}.`);
    }
  }
  return 'Decided.\nWORKFLOW_RESULT: completed';
}
