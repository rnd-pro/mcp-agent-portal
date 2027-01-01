import { createTaskArtifacts } from '../artifacts/artifact-index.js';
import { createMainIntake, documentIdOf } from '../orchestration/main-intake.js';
import { createTaskHandoff } from '../orchestration/task-handoff.js';
import { acceptanceGap, cardReport, cardRests } from './board-progress.js';
import { createRowTexts } from './owner-waiver.js';
import { createRowProjects } from './row-project.js';
import { trackerGroup } from '../resource-policy/execution-groups.js';
import { daemonPrincipal } from '../server/principal.js';
import { TASK_NUMBER_COLUMN } from './tracker-rows.js';
import { TRACKER_ROW } from '../google-workspace/linked-files.js';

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

/**
 * Row fields that map onto card fields. Each names a tracker column; unset ones are not read.
 * @typedef {object} TrackerCardFields
 * @property {string} [priority] the task priority: critical (or urgent), high, normal (or medium), low
 * @property {string} [related] related task ids, separated by commas or lines; kept as a reference, not as an
 *   ordering dependency
 * @property {string} [acceptance] acceptance criteria, one per line; they replace the default criterion
 * @property {string} [project] the Portal project the task belongs to, by registry id or name (default: the project
 *   of the repository it runs in)
 * @property {string} [repository] the Git remote of an approved registered checkout
 * @property {string} [resourceGroup] host-local group name
 * @property {string} [projectRoot] the exact approved local repository path for the card
 * @property {string} [resultDocument] the Google Doc the result is delivered to, as a link or a document id
 * @property {string} [taskNumber] the task number column (default: `Task #`); setting it makes the number part of
 *   the task input
 */

const CARD_PRIORITIES = {
  critical: 'critical',
  urgent: 'critical',
  high: 'high',
  medium: 'normal',
  normal: 'normal',
  low: 'low',
};

const ROW_CONTEXT = {
  taskNumber: 'Tracker task number',
  project: 'Project named in the tracker',
  related: 'Related tasks',
  ownerStage: 'Stage text the owner wrote before the claim',
};

function rowValue(task, field) {
  return field ? String(task.fields?.[field] ?? '').trim() : '';
}

function acceptanceLines(value) {
  return value.split('\n')
    .map(line => line.trim().replace(/^([-*\u2022]|\d+[.)])\s+/, '').trim())
    .filter(Boolean);
}

function orchestrateColumnId(board) {
  return board.columns?.find(column => column.automation?.action === 'orchestrate'
    && column.automation?.trigger === 'on_enter')?.id;
}

/**
 * Runs tracker tasks as workflow board cards: a claimed task becomes a card with a deterministic id (so a
 * second start is a no-op), the board's automation runs it, and the card's column tells the result. The card
 * id is the session id written back to the tracker row. MAIN (orchestration/main-intake.js) records each
 * intake and applies the task's logical events (revisions, pause, resume, cancellation, reassignment).
 * @param {object} options
 * @param {ReturnType<typeof import('../workflow-board-service.js').createWorkflowBoardService>} options.service
 * @param {string} [options.boardId]
 * @param {string} [options.columnId] column new cards land in (default: the board's entry column)
 * @param {string} options.sourceId
 * @param {string} [options.owner] the tracker worker id of the queue
 * @param {TrackerAutoRun} [options.autoRun]
 * @param {string[]} [options.contextFields] row fields appended to the card description as `<name>: <value>`
 * @param {string[]} [options.inputFields] the input fields of the queue (input-revision.js); a column the queue writes is
 *   never an answer of the owner
 * @param {string} [options.stageField] the column the queue shows its progress in; never read as task context
 * @param {TrackerCardFields} [options.cardFields] row fields mapped onto card fields
 * @param {string[]} [options.allowedProjectRoots] administrator-approved existing project directories
 * @param {(alert: import('./tracker-queue.js').TrackerAlert) => void} [options.onAlert]
 * @returns {import('./tracker-queue.js').TrackerDispatcher}
 */
export function createBoardDispatcher(options) {
  let {
    service,
    boardId,
    columnId,
    sourceId,
    autoRun,
    contextFields = [],
    inputFields = null,
    stageField = '',
    cardFields = {},
    owner = null,
    onAlert = () => {},
  } = options;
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
    textSource: TRACKER_ROW,
  };

  function existingCard(cardId) {
    try {
      return service.getCard(cardId);
    } catch {
      return null;
    }
  }

  // Only a stored binding or recorded session identifies a previous claim. Anyone can choose a card name.
  function cardAmong(cards, task, sessionId = null) {
    let known = [sessionId, task.sessionId].filter(Boolean);
    let own = cards.filter(card => {
      let tracker = card.metadata?.tracker ?? {};
      if (tracker.taskId) {
        return tracker.taskId === task.taskId
          && (!tracker.sourceId || tracker.sourceId === sourceId || known.includes(card.id));
      }
      return known.includes(card.id);
    });
    let named = known.map(id => own.find(card => card.id === id)).find(Boolean);
    let card = named ?? (own.length === 1 ? own[0] : null);
    return {
      card,
      problem: !card && own.length ? `Several cards belong to this task: ${own.map(item => item.id).join(', ')}.` : null,
    };
  }

  function heldCard(task, sessionId = null) {
    let cards = Object.values(service.orchestration?.stateGraph?.get('workflowCards') ?? {});
    let { card, problem } = cardAmong(cards, task, sessionId);
    if (card) return { card: existingCard(card.id) ?? card, problem };
    if (problem) return { card, problem };
    let ownId = cardIdFor(task.taskId);
    let other = existingCard(ownId)?.metadata?.tracker;
    return {
      card: null,
      problem: other?.taskId ? `Card ${ownId} belongs to task "${other.taskId}" of ${other.sourceId ?? 'another source'}.` : null,
    };
  }

  function newCardId(taskId) {
    let base = cardIdFor(taskId);
    let cards = service.orchestration.stateGraph.get('workflowCards') ?? {};
    let id = base;
    for (let suffix = 2; cards[id]; suffix++) id = `${base}-${suffix}`;
    return id;
  }

  // A card found by the row or by its task id alone gets the tracker identity a created card has.
  function syncIdentity(card, task) {
    let tracker = card.metadata?.tracker;
    if (tracker?.taskId === task.taskId && tracker.sourceId === sourceId) return card;
    let updated = service.updateWorkItem({
      cardId: card.id,
      patch: {
        metadata: {
          ...card.metadata,
          tracker: {
            ...tracker,
            sourceId,
            taskId: task.taskId,
            rowKey: task.rowKey,
          },
        },
      },
    }, context);
    if (updated.ok === false) throw new Error(`Card ${card.id} did not take the tracker identity of ${task.taskId}.`);
    return updated.card;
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

  // Priority, acceptance criteria, project and related tasks from the row, when their fields are mapped and set.
  function rowCardFields(task) {
    let resourceGroup = cardFields.resourceGroup ? trackerGroup(rowValue(task, cardFields.resourceGroup)) : null;
    let priority = CARD_PRIORITIES[rowValue(task, cardFields.priority).toLowerCase()];
    let acceptanceCriteria = acceptanceLines(rowValue(task, cardFields.acceptance));
    let projectId = rowValue(task, cardFields.project);
    let related = rowValue(task, cardFields.related).split(/[\s,;]+/).filter(Boolean);
    return {
      ...(resourceGroup ? { resourceGroup } : {}),
      ...(priority ? { priority } : {}),
      ...(acceptanceCriteria.length ? { acceptanceCriteria } : {}),
      ...(projectId ? { projectId } : {}),
      related,
      relatedCardIds: related.map(relatedCardId).filter(Boolean),
    };
  }

  // The board card of a related task, named by its task id or its task number.
  function relatedCardId(reference) {
    let cards = Object.values(service.orchestration?.stateGraph?.get('workflowCards') ?? {});
    let { card, problem } = cardAmong(cards, { taskId: reference });
    if (card || problem) return card?.id ?? null;
    let number = reference.replace(/^#/, '');
    return cards.find(card => {
      let tracker = card.metadata?.tracker;
      return tracker?.sourceId === sourceId && String(tracker.taskNumber ?? '').replace(/^#/, '') === number;
    })?.id ?? null;
  }

  let projects = createRowProjects({
    service,
    allowedProjectRoots: options.allowedProjectRoots,
    context,
  });

  function rowResultDocument(task) {
    return rowValue(task, cardFields.resultDocument) || null;
  }

  function rowTaskNumber(task) {
    return rowValue(task, cardFields.taskNumber ?? TASK_NUMBER_COLUMN);
  }

  // A stored number survives an empty cell: only a non-empty number is written, and only when it changes.
  function syncTaskNumber(card, task) {
    let taskNumber = rowTaskNumber(task);
    if (!taskNumber || card.metadata?.tracker?.taskNumber === taskNumber) return card;
    let updated = service.updateWorkItem({
      cardId: card.id,
      patch: {
        metadata: {
          ...card.metadata,
          tracker: {
            ...card.metadata?.tracker,
            taskNumber,
          },
        },
      },
    }, context);
    return updated.ok === false ? card : updated.card ?? card;
  }

  // What the owner states now, else what the card already holds from the claim.
  function withOwnerStage(task, card) {
    return 'ownerStage' in task ? task : {
      ...task,
      ownerStage: card?.metadata?.tracker?.ownerStage ?? null,
    };
  }

  function syncOwnerStage(card, task) {
    if (task.ownerStage === (card.metadata?.tracker?.ownerStage ?? null)) return card;
    let updated = service.updateWorkItem({
      cardId: card.id,
      patch: {
        metadata: {
          ...card.metadata,
          tracker: {
            ...card.metadata?.tracker,
            ownerStage: task.ownerStage,
          },
        },
      },
    }, context);
    if (updated.ok === false) throw new Error(`Card ${card.id} did not take the owner's stage text.`);
    return updated.card;
  }

  function relatedLine(task) {
    let related = rowValue(task, cardFields.related);
    let { relatedCardIds } = rowCardFields(task);
    return related && relatedCardIds.length ? `${related} (cards on this board: ${relatedCardIds.join(', ')})` : related;
  }

  function cardDescription(task) {
    let rowContext = [
      [ROW_CONTEXT.taskNumber, rowTaskNumber(task)],
      [ROW_CONTEXT.project, rowValue(task, cardFields.project)],
      [ROW_CONTEXT.related, relatedLine(task)],
      [ROW_CONTEXT.ownerStage, task.ownerStage],
    ];
    return [
      task.description,
      ...ownerInput(task),
      ...contextLines(rowContext),
    ].filter(Boolean).join('\n\n');
  }

  function contextLines(entries) {
    return entries.filter(([, value]) => value).map(([name, value]) => `${name}: ${value}`);
  }

  // The context the owner writes for the task, as the card description states it.
  function ownerInput(task) {
    let added = contextFields.filter(name => name !== stageField && name !== cardFields.related && name !== cardFields.project);
    return contextLines(added.map(name => [name, String(task.fields[name] ?? '').trim()]));
  }

  // Whether the card description holds exactly these inputs: the row context or the end follows them.
  function statesInput(card, input) {
    let block = ['', ...input, ''].join('\n\n');
    let [, ...rest] = `\n\n${card.body ?? ''}\n\n`.split(block);
    return !input.length || rest.some(after => !after || Object.values(ROW_CONTEXT).some(label => after.startsWith(`${label}: `)));
  }

  // An open project question outlasts an edit of the row, unless the project is known now or the owner wrote new input.
  function openProjectQuestion(card, task) {
    let question = projects.stillOpen(card, rowValue(task, cardFields.project));
    return question && statesInput(card, ownerInput(task)) ? question : null;
  }

  function rowProject(task, projectId) {
    return projects.assignment(task.taskId, {
      root: rowValue(task, cardFields.projectRoot),
      repository: rowValue(task, cardFields.repository),
      projectId,
    });
  }

  // Recheck MAIN's project against the same registered checkout as at intake.
  function cardContent(task, card) {
    let { priority, acceptanceCriteria, resourceGroup, projectId } = rowCardFields(task);
    let project = card?.metadata?.mainRequest ? rowProject(task, projectId) : null;
    return {
      title: task.title,
      description: cardDescription(task),
      ...(resourceGroup ? { resourceGroup } : {}),
      ...(priority ? { priority } : {}),
      ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
      requestedProject: project?.projectId ?? projectId ?? null,
    };
  }

  // The fields that state the task, for the answers of the owner. An answer is usually in a context field.
  function rowInput(task) {
    let names = new Set([...contextFields, ...Object.values(cardFields)]
      .filter(name => name && name !== stageField && (!inputFields || inputFields.includes(name))));
    return [
      ...[...names].map(name => [name, String(task.fields?.[name] ?? '')]),
      ['description', task.description ?? String(task.fields?.description ?? '')],
      ['title', task.title ?? ''],
    ];
  }

  let rowTexts = createRowTexts({
    contextFields, cardFields, inputFields, stageField,
  });

  let main = createMainIntake({
    rowInput,
    service,
    sourceId,
    owner,
    context,
    cardContent,
    contextFields,
    resultDocumentOf: rowResultDocument,
    openQuestionOf: openProjectQuestion,
    asksIntakeQuestion: projects.asksForProject,
  });

  let handoffState = createTaskHandoff(service, main.closedKind);

  function takeIntake(task, card) {
    main.ready({
      task,
      card,
      revision: task.revision ?? 1,
      fingerprint: task.fingerprint ?? null,
      claimToken: task.claim?.token ?? null,
      related: {
        taskIds: rowCardFields(task).related,
        cardIdOf: relatedCardId,
      },
    });
  }

  function warnNotStarted(task, reason) {
    onAlert({
      type: 'tracker',
      reason: 'auto_run_waiting',
      message: `Task ${task.taskId} is on the board but has not started yet: ${reason}.`,
      taskId: task.taskId,
    });
  }

  return {
    artifactLookup() {
      let { stateGraph } = service.orchestration;
      let cards = stateGraph.get('workflowCards') ?? {};
      let artifactsOf = createTaskArtifacts(cards, stateGraph.get('reviewSets'));
      let byTaskId = new Map();
      for (let card of Object.values(cards)) {
        let taskId = card.metadata?.tracker?.taskId;
        if (byTaskId.has(taskId)) byTaskId.get(taskId).push(card);
        else byTaskId.set(taskId, [card]);
      }
      return task => {
        let named = [cardIdFor(task.taskId), task.sessionId].map(id => cards[id]).filter(Boolean);
        let { card, problem } = cardAmong([...new Set([...(byTaskId.get(task.taskId) ?? []), ...named])], task);
        if (card) return artifactsOf(card.id);
        return problem || named.length ? null : [];
      };
    },
    locate(task, sessionId) {
      let { card, problem } = heldCard(task, sessionId);
      return {
        card: card ? {
          sessionId: card.id,
          revision: card.metadata?.tracker?.revision ?? 0,
          closed: main.isClosed(card),
        } : null,
        problem,
      };
    },
    async handoff(sessionId) {
      return existingCard(sessionId) ? handoffState(sessionId) : {
        state: 'ready',
        detail: 'Its card no longer exists here.',
      };
    },
    acceptanceGap(sessionId, task) {
      let card = existingCard(sessionId);
      return card ? acceptanceGap(service, card, rowTexts(task)) : {
        reason: 'its card no longer exists',
      };
    },
    retryPush: cardId => service.retryPush(cardId),
    rests: sessionId => cardRests(service, service.getCard(sessionId)),
    async start(task) {
      let { card: existing, problem } = heldCard(task, task.cardId);
      if (!problem && !existing && task.cardId) problem = `Card ${task.cardId} of this task no longer exists.`;
      if (problem) throw new Error(problem);
      let cardId = existing?.id ?? newCardId(task.taskId);
      let { related, relatedCardIds, ...fromRow } = rowCardFields(task);
      if (existing) {
        task = withOwnerStage(task, existing);
        let current = syncOwnerStage(syncTaskNumber(syncIdentity(existing, task), task), task);
        if (fromRow.resourceGroup && fromRow.resourceGroup !== current.resourceGroup) {
          let updated = service.updateWorkItem({ cardId, patch: { resourceGroup: fromRow.resourceGroup } }, context);
          if (updated.ok === false) throw new Error('The card rejected its resource group.');
          current = updated.card;
        }
        let continued = await main.continueTask(current, task);
        takeIntake(task, continued.card);
        if (continued.held) warnNotStarted(task, continued.held);
        return {
          sessionId: cardId,
        };
      }
      let { deliverable, ...target } = placement(task);
      let project = rowProject(task, fromRow.projectId);
      let column = service.ensureBoard(boardId).columns.find(item => item.id === target.columnId);
      let question = project.cwd ? {} : projects.openQuestion(column, fromRow.projectId);
      let revision = task.revision ?? 1;
      // Named from the first delegation on, so that delegation records the document's baseline revision.
      let resultDocumentId = documentIdOf(rowResultDocument(task));
      let taskNumber = rowTaskNumber(task);
      let result = await service.createWorkItem({
        id: cardId,
        ...(boardId ? { boardId } : {}),
        ...target,
        ...fromRow,
        ...project,
        title: task.title,
        description: cardDescription(task),
        metadata: {
          tracker: {
            sourceId,
            taskId: task.taskId,
            rowKey: task.rowKey,
            revision,
            workRevision: revision,
            fingerprint: task.fingerprint ?? null,
            ...(taskNumber ? {
              taskNumber,
            } : {}),
            ...(task.ownerStage ? {
              ownerStage: task.ownerStage,
            } : {}),
            ...(related.length ? {
              related,
              relatedCardIds,
            } : {}),
          },
          ...question,
          ...(deliverable ? { deliverable } : {}),
          ...(resultDocumentId ? {
            resultDocument: {
              documentId: resultDocumentId,
            },
          } : {}),
        },
      }, context);
      if (result.ok === false) {
        let reason = result.failures?.map(failure => failure.reason).join('; ') || result.status || 'rejected';
        throw new Error(`Workflow board refused task ${task.taskId}: ${reason}`);
      }
      takeIntake(task, existingCard(result.card.id) ?? result.card);
      if (target.owner && !question.escalation && result.orchestration?.ok === false) {
        warnNotStarted(task, result.orchestration.reason);
      }
      return {
        sessionId: result.card.id,
      };
    },
    applyEvent(sessionId, task, event) {
      let card = existingCard(sessionId);
      if (card) syncTaskNumber(card, task);
      return main.apply(sessionId, withOwnerStage(task, card), event);
    },
    delivered(delivery) {
      main.delivered(delivery);
    },
    async status(sessionId, task, { settling = false, asked = false, turnWaitedMs = 0 } = {}) {
      let card;
      try {
        card = service.getCard(sessionId);
      } catch (error) {
        if (error?.message === `Workflow card not found: ${sessionId}`) return 'unknown';
        onAlert({
          type: 'tracker',
          reason: 'status_unavailable',
          message: `Could not observe workflow card ${sessionId}: ${error?.message ?? String(error)}. Retrying on the next poll.`,
        });
        return {
          state: 'running',
          assumed: true,
        };
      }
      if (!card) return 'unknown';
      if (projects.answerWhenRegistered(card)) card = service.getCard(sessionId);
      try {
        if (task) main.followQuestions(card, task, {
          settling,
          asked,
        });
      } catch (error) {
        onAlert({
          type: 'tracker',
          reason: 'owner_question',
          message: `Could not follow the questions of workflow card ${sessionId}: ${error?.message ?? String(error)}. Retrying on the next poll.`,
        });
      }
      return cardReport(service, service.getCard(sessionId), task ? rowTexts(task) : null, turnWaitedMs);
    },
  };
}
