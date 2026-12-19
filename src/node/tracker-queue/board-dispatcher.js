import fs from 'node:fs';
import path from 'node:path';

import { createMainIntake, documentIdOf } from '../orchestration/main-intake.js';
import { projectTabsFor } from '../project-tabs.js';
import { answerExcerpt, commitOutput, failureDetailOf, finishNotification, oneLine, ORCHESTRATOR_WAITS, singleCardProgress } from './board-report.js';
import { trackerGroup } from '../resource-policy/execution-groups.js';
import { daemonPrincipal } from '../server/principal.js';
import { childRunState, hasActiveRun, runReport, waitingRollupReport } from './tracker-reports.js';
import { TASK_NUMBER_COLUMN } from './tracker-rows.js';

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
      relatedCardIds: related.map(cardIdFor).filter(id => existingCard(id)),
    };
  }

  function approvedProjectRoot(task) {
    let root = rowValue(task, cardFields.projectRoot);
    if (!root) return null;
    if (path.isAbsolute(root)) {
      let resolved = path.resolve(root);
      let approved = (options.allowedProjectRoots ?? []).some(candidate =>
        typeof candidate === 'string' && path.isAbsolute(candidate) && path.resolve(candidate) === resolved);
      if (approved) {
        try {
          if (fs.statSync(resolved).isDirectory()) return fs.realpathSync(resolved);
        } catch {
          // An unavailable approved directory is not safe to use.
        }
      }
    }
    throw new Error(`Unapproved or unavailable project root for task ${task.taskId}: ${root}`);
  }

  function assignment(task, projectId) {
    let cwd = approvedProjectRoot(task);
    let url = rowValue(task, cardFields.repository);
    if (!url && !cwd) return {};
    let tabs = projectTabsFor(service.orchestration.stateGraph);
    if (url) {
      let project = tabs.projectForRemote(url, options.allowedProjectRoots ?? []);
      if (!project || (cwd && cwd !== fs.realpathSync(project.path))) {
        throw new Error('Tracker repository must match one approved registered checkout for ' + task.taskId);
      }
      cwd = fs.realpathSync(project.path);
    }
    let directory = tabs.resolveProjectIdentity({ cwd });
    let declared = projectId ? tabs.resolveProjectIdentity({ projectId }) : null;
    if (directory.candidates.length || declared?.candidates.length
      || (directory.projectId && projectId && directory.projectId !== declared.projectId)) {
      throw new Error('Resolve conflicting tracker project and repository for ' + task.taskId);
    }
    return { cwd, ...(directory.projectId ? { projectId: directory.projectId } : {}) };
  }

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

  function columnTitle(column) {
    return column?.title ?? column?.id ?? 'Unknown column';
  }

  function childColumn(child) {
    return service.ensureBoard(child.boardId).columns?.find(item => item.id === child.columnId);
  }

  function childStage(child) {
    return `${columnTitle(childColumn(child))}: ${child.title ?? child.id}`;
  }

  // The report of a card that is not closed, with its progress and stage: the share of closed descendants when
  // the card is decomposed (below 100 until it closes), the column or the active child otherwise.
  function runningReport(report, board, column, descendants, closeKinds) {
    let openChild = descendants.find(child => !closeKinds.has(child.columnId));
    let closed = descendants.filter(child => closeKinds.has(child.columnId)).length;
    let progress = descendants.length
      ? Math.min(99, Math.floor((closed * 100) / descendants.length))
      : singleCardProgress(board, column);
    let stage = openChild ? childStage(openChild) : columnTitle(column);
    if (ORCHESTRATOR_WAITS.has(report.kind)) stage = `${columnTitle(column)}: waiting for the orchestrator`;
    else if (report.state === 'waiting') stage = `Waiting: ${report.reason}`;
    return {
      ...report,
      progress,
      stage: oneLine(stage),
    };
  }

  // A card that is not closed runs, waits for a person's decision (the await_human lane, or a needs_human
  // episode), or waits for something else (capacity, a dependency, a backoff timer...).
  /** @returns {import('./tracker-reports.js').TrackerRunReport} */
  function progressReport(card, column) {
    let waiting = service.cardWaiting(card.id);
    if (column?.automation?.action === 'await_human' || waiting?.reason === 'human' || waiting?.reason === 'run_error') {
      let escalation = card.metadata?.escalation;
      let runErrorReason = waiting?.reason === 'run_error'
        ? (waiting.detail ?? waiting.message ?? 'run_error')
        : null;
      return {
        state: 'waiting',
        kind: 'decision',
        reason: runErrorReason ?? escalation?.lastEscalation?.detail ?? escalation?.detail ?? column?.title ?? column?.id ?? 'decision',
      };
    }
    if (waiting) {
      return {
        state: 'waiting',
        kind: waiting.reason,
        reason: waiting.cause ? `${waiting.reason} (${waiting.cause})` : waiting.reason,
      };
    }
    return { state: 'running' };
  }

  function childRollup(child) {
    let report = progressReport(child, childColumn(child));
    return { id: child.id, title: child.title ?? child.id, state: childRunState(report), question: report.reason };
  }

  /**
   * The orchestrator's answer for the owner rides on a running or waiting report; the queue writes it to the row.
   * @param {object} card
   * @param {string|object} report
   * @returns {string|object}
   */
  function withOwnerAnswer(card, report) {
    let answer = card.metadata?.ownerAnswer ?? null;
    return answer ? { ...runReport(report), answer: { key: answer.key, text: answer.text } } : report;
  }

  // The card content a row states, for a new input revision.
  function cardContent(task) {
    let { priority, acceptanceCriteria, resourceGroup } = rowCardFields(task);
    return {
      title: task.title,
      description: cardDescription(task),
      ...(resourceGroup ? { resourceGroup } : {}),
      ...(priority ? { priority } : {}),
      ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
    };
  }

  let main = createMainIntake({
    service,
    sourceId,
    owner,
    context,
    cardContent,
    contextFields,
    resultDocumentOf: rowResultDocument,
  });

  function takeIntake(task, card) {
    main.ready({
      task,
      card,
      revision: task.revision ?? 1,
      fingerprint: task.fingerprint ?? null,
      claimToken: task.claim?.token ?? null,
      related: {
        taskIds: rowCardFields(task).related,
        cardIdOf: taskId => (existingCard(cardIdFor(taskId)) ? cardIdFor(taskId) : null),
      },
    });
  }

  return {
    async start(task) {
      let cardId = cardIdFor(task.taskId);
      let { related, relatedCardIds, ...fromRow } = rowCardFields(task);
      let existing = existingCard(cardId);
      if (existing) {
        let current = syncTaskNumber(existing, task);
        if (fromRow.resourceGroup && fromRow.resourceGroup !== current.resourceGroup) {
          let updated = service.updateWorkItem({ cardId, patch: { resourceGroup: fromRow.resourceGroup } }, context);
          if (updated.ok === false) throw new Error('The card rejected its resource group.');
          current = updated.card;
        }
        main.resumeReclaimed(current);
        takeIntake(task, current);
        return {
          sessionId: cardId,
        };
      }
      let { deliverable, ...target } = placement(task);
      let project = assignment(task, fromRow.projectId);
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
            ...(related.length ? {
              related,
              relatedCardIds,
            } : {}),
          },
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
    applyEvent(sessionId, task, event) {
      let card = existingCard(sessionId);
      if (card) syncTaskNumber(card, task);
      return main.apply(sessionId, task, event);
    },
    delivered(delivery) {
      main.delivered(delivery);
    },
    async status(sessionId) {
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
        return 'running';
      }
      if (!card) return 'unknown';
      let board = service.ensureBoard(card.boardId);
      let column = board.columns?.find(item => item.id === card.columnId);
      let closeKinds = new Map(board.columns
        .filter(item => item.automation?.action === 'close')
        .map(item => [item.id, item.automation.closeKind]));
      let descendants = service.descendantCardsOf(card.id);
      // An open descendant outranks a rejected one: the delegated work is still running. One held by the
      // run cap waits for the owner, so its escalation is what the closed card reports.
      let open = descendants.filter(child => !closeKinds.has(child.columnId));
      let closed = column?.automation?.action === 'close';
      if (!closed || open.length) {
        let lane = board.columns.find(item => item.automation?.action === 'await_human');
        let held = closed ? open.find(child => child.columnId === lane?.id && child.metadata?.rootConvergenceBreached) : null;
        let base = held ? progressReport(held, lane) : progressReport(card, column);
        if (base.state === 'running' && open.length && !hasActiveRun(service.getRunsForCard(card.id))) {
          base = waitingRollupReport(open.map(childRollup)) ?? base;
        }
        return withOwnerAnswer(card, runningReport(base, board, column, descendants, closeKinds));
      }
      let rejectedChild = descendants.find(child => closeKinds.get(child.columnId) === 'rejected');
      let failed = column.automation.closeKind === 'rejected' || Boolean(rejectedChild);
      let published = commitOutput(card);
      let failureDetail = failed ? failureDetailOf(card, rejectedChild) : '';
      let failureReason = failureDetail ? oneLine(failureDetail) || null : null;
      let failureNotice = failureDetail ? `Failed: ${failureDetail}` : null;
      // The answer stays in the Portal chat of the card's last completed execution (P6).
      let answerChatId = service.getRunsForCard(card.id)
        .filter(run => run.status === 'completed' && run.routing?.stage === 'execute' && run.chatId)
        .at(-1)?.chatId ?? card.entityRefs?.chatId ?? null;
      let excerpt = answerExcerpt(answerChatId);
      let header = `Board ${board.id}, card ${card.id} (${column.title ?? column.id})${published}${answerChatId ? `; answer in chat ${answerChatId}` : ''}`;
      return {
        state: failed ? 'failed' : 'done',
        revision: card.metadata?.tracker?.revision ?? null,
        output: excerpt ? `${header}\n\n${excerpt}` : header,
        ...(failureReason ? { reason: failureReason } : {}),
        ...finishNotification(card, failureNotice),
      };
    },
  };
}
