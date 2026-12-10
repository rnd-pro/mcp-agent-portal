import { daemonPrincipal } from '../server/principal.js';

/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */

const CARD_PREFIX = 'tracker-';

function cardIdFor(taskId) {
  let slug = taskId.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return `${CARD_PREFIX}${slug || 'task'}`;
}

/**
 * Runs tracker tasks as workflow board cards: a claimed task becomes a card with a deterministic id (so a
 * second start is a no-op), the board's automation runs it, and the card's column tells the result. The card
 * id is the session id written back to the tracker row.
 * @param {object} options
 * @param {ReturnType<typeof import('../workflow-board-service.js').createWorkflowBoardService>} options.service
 * @param {string} [options.boardId]
 * @param {string} [options.columnId] column new cards land in (default: the board's entry column)
 * @param {string} options.sourceId
 * @returns {import('./tracker-queue.js').TrackerDispatcher}
 */
export function createBoardDispatcher(options) {
  let { service, boardId, columnId, sourceId } = options;
  let context = {
    principal: daemonPrincipal({
      channel: 'daemon',
    }),
  };

  function existingCard(cardId) {
    try {
      return service.getCard(cardId);
    } catch {
      return null;
    }
  }

  return {
    async start(task) {
      let cardId = cardIdFor(task.taskId);
      if (existingCard(cardId)) {
        return {
          sessionId: cardId,
        };
      }
      let result = await service.createWorkItem({
        id: cardId,
        ...(boardId ? { boardId } : {}),
        ...(columnId ? { columnId } : {}),
        title: task.title,
        description: task.description,
        metadata: {
          tracker: {
            sourceId,
            taskId: task.taskId,
            rowKey: task.rowKey,
          },
        },
      }, context);
      if (result.ok === false) {
        let reason = result.failures?.map(failure => failure.reason).join('; ') || result.status || 'rejected';
        throw new Error(`Workflow board refused task ${task.taskId}: ${reason}`);
      }
      return {
        sessionId: result.card.id,
      };
    },
    async status(sessionId) {
      let card = existingCard(sessionId);
      if (!card) return 'unknown';
      let board = service.ensureBoard(card.boardId);
      let column = board.columns?.find(item => item.id === card.columnId);
      if (column?.automation?.action !== 'close') return 'running';
      return column.automation.closeKind === 'rejected' ? 'failed' : 'done';
    },
  };
}
