import { daemonPrincipal } from '../server/principal.js';

/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */

const CARD_PREFIX = 'tracker-';

function cardIdFor(taskId) {
  let slug = taskId.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return `${CARD_PREFIX}${slug || 'task'}`;
}

/**
 * Tasks claimed in one of `statuses` skip intake: the card lands in an automated column with the execution
 * contract the board's auto-orchestration needs (owner and acceptance criteria), so it runs without approval.
 * @typedef {object} TrackerAutoRun
 * @property {string[]} statuses tracker statuses that run automatically (case-insensitive)
 * @property {string} [columnId] default: the board's column that orchestrates on enter
 * @property {string} [owner] card owner (default 'orchestrator')
 * @property {string[]} [acceptanceCriteria] default: one criterion naming the task title
 * @property {'low'|'normal'|'high'} [complexity] complexity of the cards for the model routing policy; each
 *   stage's model comes from that policy (agentPortal.modelRouting), the provider from agentPortal.providers
 * @property {string} [codeField] row field naming the code target of a task (for example `Repo`): a task with
 *   it empty is result-only, so the board closes it on its verified result without a commit or publication
 */

function orchestrateColumnId(board) {
  return board.columns?.find(column => column.automation?.action === 'orchestrate'
    && column.automation?.trigger === 'on_enter')?.id;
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
 * @param {TrackerAutoRun} [options.autoRun]
 * @param {string[]} [options.contextFields] row fields appended to the card description as `<name>: <value>`
 * @param {(alert: import('./tracker-queue.js').TrackerAlert) => void} [options.onAlert]
 * @returns {import('./tracker-queue.js').TrackerDispatcher}
 */
export function createBoardDispatcher(options) {
  let { service, boardId, columnId, sourceId, autoRun, contextFields = [], onAlert = () => {} } = options;
  if (autoRun?.model || autoRun?.provider) {
    // One model for every stage was a routing override that also broke session reuse; the board now
    // routes each stage through the central policies.
    console.error('[tracker-queue] autoRun.model and autoRun.provider are ignored: stage models come from agentPortal.modelRouting and providers from agentPortal.providers.');
  }
  let autoStatuses = new Set((autoRun?.statuses ?? []).map(status => status.toLowerCase()));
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

  function placement(task) {
    let status = (task.claimedStatus ?? task.status).toLowerCase();
    if (!autoStatuses.has(status)) {
      return columnId ? {
        columnId,
      } : {};
    }
    let autoColumnId = autoRun.columnId ?? orchestrateColumnId(service.ensureBoard(boardId));
    if (!autoColumnId) throw new Error('The workflow board has no column that orchestrates on enter for automatic runs.');
    return {
      columnId: autoColumnId,
      owner: autoRun.owner ?? 'orchestrator',
      acceptanceCriteria: autoRun.acceptanceCriteria ?? [
        `The tracker task "${task.title}" is done as described.`,
      ],
      ...(autoRun.complexity ? { complexity: autoRun.complexity } : {}),
      ...(autoRun.codeField ? { deliverable: String(task.fields?.[autoRun.codeField] ?? '').trim() ? 'code' : 'result' } : {}),
    };
  }

  function cardDescription(task) {
    let context = contextFields
      .map(name => [name, String(task.fields[name] ?? '').trim()])
      .filter(([, value]) => value)
      .map(([name, value]) => `${name}: ${value}`);
    return [
      task.description,
      ...context,
    ].filter(Boolean).join('\n\n');
  }

  return {
    async start(task) {
      let cardId = cardIdFor(task.taskId);
      if (existingCard(cardId)) {
        return {
          sessionId: cardId,
        };
      }
      let { deliverable, ...target } = placement(task);
      let result = await service.createWorkItem({
        id: cardId,
        ...(boardId ? { boardId } : {}),
        ...target,
        title: task.title,
        description: cardDescription(task),
        metadata: {
          tracker: {
            sourceId,
            taskId: task.taskId,
            rowKey: task.rowKey,
          },
          ...(deliverable ? { deliverable } : {}),
        },
      }, context);
      if (result.ok === false) {
        let reason = result.failures?.map(failure => failure.reason).join('; ') || result.status || 'rejected';
        throw new Error(`Workflow board refused task ${task.taskId}: ${reason}`);
      }
      if (target.owner && result.orchestration?.ok === false) {
        onAlert({
          type: 'tracker',
          reason: 'auto_run_waiting',
          message: `Task ${task.taskId} is on the board but has not started yet: ${result.orchestration.reason}.`,
          taskId: task.taskId,
        });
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
      let failed = column.automation.closeKind === 'rejected';
      let detail = card.metadata?.escalation?.lastEscalation?.detail;
      let publication = card.metadata?.publication;
      let published = publication?.commit
        ? `; commit ${publication.commit.slice(0, 12)} on ${publication.branch}${publication.baseRef ? `, merged into ${publication.baseRef}` : ''}`
        : '';
      return {
        state: failed ? 'failed' : 'done',
        output: `Board ${board.id}, card ${card.id} (${column.title ?? column.id})${published}`,
        ...(failed && detail ? { notification: `Failed: ${detail}` } : {}),
      };
    },
  };
}
