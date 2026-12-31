// MAIN's tracker intake: the deterministic part of the logical MAIN session. A ready task is taken once per
// task id, revision and claim; MAIN records why it was routed where it was (with the tracker row as the
// source), its acceptance, priority, related work and the permission references in force, and later maps
// each logical tracker event onto the board: a new revision replans only the affected card and fences its
// stale result, pause/resume/cancel control the card, a reassignment pauses it until a fresh claim or its
// return, and it closes when the task ends under the other worker.
// Every record goes to the journal with a deterministic id, so a retried event is applied once.
import { cardPauses, pauseTree, REASSIGNED_PAUSE_REASON, resumeTree, TRACKER_PAUSE_REASON } from './card-pause.js';
import { eventRecords, journalEventId } from './orchestration-journal.js';
import { createOwnerAnswers } from './owner-answers.js';
import { shortList, shownTitle } from './task-handoff.js';
import { projectTabsFor } from '../project-tabs.js';

const DOCS_LINK = /\/document\/d\/([A-Za-z0-9_-]{10,})/;
const DOCUMENT_ID = /^[A-Za-z0-9_-]{20,}$/;

/**
 * The document id of a Google Docs link or a bare document id; null for anything else.
 * @param {string|null|undefined} value
 * @returns {string|null}
 */
export function documentIdOf(value) {
  let text = String(value ?? '').trim();
  if (!text) return null;
  let linked = text.match(DOCS_LINK);
  if (linked) return linked[1];
  return DOCUMENT_ID.test(text) ? text : null;
}

/**
 * @typedef {object} CardContent card fields a tracker row states
 * @property {string} [title]
 * @property {string} [description]
 * @property {string[]} [acceptanceCriteria]
 * @property {string} [priority]
 */

/**
 * @param {object} options
 * @param {object} options.service the workflow board service
 * @param {string} options.sourceId
 * @param {string|null} [options.owner] the tracker worker id of this queue
 * @param {string[]} [options.contextFields] row fields that only add context to the card description
 * @param {object} options.context the principal context MAIN acts with
 * @param {(task: object, card?: object) => CardContent} options.cardContent
 * @param {(task: object) => [string, string][]} options.rowInput the input fields of a row with their names
 * @param {(task: object) => string|null} [options.resultDocumentOf] the result document a row names: a Google
 *   Docs link or a document id
 * @param {(card: object, task: object) => object|null} [options.openQuestionOf] the question of the intake that a
 *   change of the row leaves open, so that no run starts for it
 * @param {(card: object) => boolean} [options.asksIntakeQuestion] whether the card still asks the question of the intake
 */
export function createMainIntake({
  service,
  sourceId,
  owner = null,
  context,
  cardContent,
  rowInput,
  contextFields = [],
  resultDocumentOf = () => null,
  openQuestionOf = () => null,
  asksIntakeQuestion = () => false,
}) {
  let orchestration = service.orchestration;
  let {
    answerNote, giveAnswer, hasLiveRun, hasQuestion, hasShownQuestions, needsAnswer, noteQuestions, showsQuestion,
  } = createOwnerAnswers({
    service,
    context,
    rowInput,
    cardOrNull,
    trackerSource,
  });

  function trackerSource(task, revision) {
    return `tracker:${sourceId}#row${task.rowKey}@rev${revision}`;
  }

  function cardOrNull(cardId) {
    try {
      return service.getCard(cardId);
    } catch {
      return null;
    }
  }

  function closedKind(card) {
    let board = service.ensureBoard(card.boardId);
    let column = board.columns?.find(item => item.id === card.columnId);
    return column?.automation?.action === 'close' ? (column.automation.closeKind ?? 'done') : null;
  }

  function isClosed(card) {
    return Boolean(closedKind(card));
  }

  // A rejected task delivered nothing, so a link to it is over but not resolved.
  function linkOutcome(card) {
    let kind = card ? closedKind(card) : null;
    return {
      resolved: Boolean(kind) && kind !== 'rejected',
      ...(kind === 'rejected' ? { rejected: true } : {}),
    };
  }

  function endpoint(card, taskId = null) {
    return {
      cardId: card?.id ?? null,
      taskId: taskId ?? card?.metadata?.tracker?.taskId ?? null,
      projectId: card?.projectId ?? null,
    };
  }

  function dependencyRecords(card, taskId, related) {
    let records = [];
    for (let relatedTaskId of related.taskIds) {
      let relatedCard = related.cardIdOf(relatedTaskId) ? cardOrNull(related.cardIdOf(relatedTaskId)) : null;
      records.push({
        type: 'dependency',
        relation: 'related',
        from: endpoint(card, taskId),
        to: relatedCard ? endpoint(relatedCard, relatedTaskId) : {
          cardId: null,
          taskId: relatedTaskId,
          projectId: null,
        },
        crossProject: Boolean(relatedCard && relatedCard.projectId !== card.projectId),
        ...linkOutcome(relatedCard),
      });
    }
    for (let edge of card.dependsOn ?? []) {
      let upstream = cardOrNull(edge.cardId);
      records.push({
        type: 'dependency',
        relation: 'depends_on',
        from: endpoint(card, taskId),
        to: endpoint(upstream ?? { id: edge.cardId }),
        crossProject: Boolean(upstream && upstream.projectId !== card.projectId),
        ...linkOutcome(upstream),
      });
    }
    return records;
  }

  // A Related reference MAIN took before the other task had a card: now that it has one, the link is
  // completed on the card that holds it, and MAIN tells the other project (orchestration-state.js).
  function completeEarlierLinks(card, taskId) {
    orchestration.consolidatePending();
    let mainCheckpoint = orchestration.checkpoints.get(orchestration.MAIN_SCOPE);
    for (let dependency of mainCheckpoint?.dependencies ?? []) {
      if (dependency.status !== 'open' || dependency.counterpart || dependency.to.cardId || dependency.to.taskId !== taskId) continue;
      let holder = dependency.from.cardId ? cardOrNull(dependency.from.cardId) : null;
      if (!holder) continue;
      record(journalEventId('dependency', `${dependency.key}:card:${card.id}`), 'dependency', holder, `${taskId} is card ${card.id} in project ${card.projectId ?? 'none'} now.`, [
        {
          type: 'dependency',
          relation: dependency.relation,
          from: dependency.from,
          to: endpoint(card, taskId),
          crossProject: holder.projectId !== card.projectId,
          ...linkOutcome(card),
        },
      ]);
    }
  }

  // Where a card works, for its project identity.
  function workOf(card) {
    return {
      projectId: card?.metadata?.requestedProject ?? card?.projectId ?? null,
      cwd: card?.cwd ?? null,
      repoRoot: card?.metadata?.worktree?.repoRoot ?? null,
    };
  }

  function projectRecords(identity, base, task, card) {
    if (identity.status === 'resolved') return [];
    let candidates = identity.candidates.length ? `; candidates: ${identity.candidates.join(', ')}` : '';
    return [
      {
        type: 'decision',
        ...base,
        key: `project:${task.taskId}`,
        kind: 'project_unresolved',
        text: `The project of ${task.taskId} (card ${card.id}, project ${card.projectId ?? 'none'}) is unresolved: ${identity.reason}${candidates}. No project tab was opened.`,
        reason: 'project identity from the registry, the repository and its remote',
        candidates: identity.candidates,
      },
    ];
  }

  // A distinct assignment (task and claim; a revision is not one) shows the tabs of the projects it
  // affects in the background: the card's project and the projects of cross-project dependencies.
  function showAssignedProjects(assignmentKey, card, dependencies) {
    let tabs = projectTabsFor(orchestration.stateGraph);
    tabs.noteAssignment({
      key: assignmentKey,
      cardId: card.id,
      ...workOf(card),
    });
    for (let dependency of dependencies) {
      let other = dependency.crossProject && dependency.to.cardId ? cardOrNull(dependency.to.cardId) : null;
      if (!other) continue;
      tabs.noteAssignment({
        key: `${assignmentKey}:${other.id}`,
        cardId: other.id,
        ...workOf(other),
      });
    }
  }

  // The card delivers its result to the document its row names (google-workspace/doc-result-delivery.js). A new
  // document replaces the old one with its baseline; the same document keeps the recorded baseline.
  function syncResultDocument(card, task) {
    let documentId = documentIdOf(resultDocumentOf(task));
    if (!documentId || card.metadata?.resultDocument?.documentId === documentId) return card;
    let updated = service.updateWorkItem({
      cardId: card.id,
      patch: {
        metadata: {
          ...card.metadata,
          resultDocument: {
            documentId,
          },
        },
      },
    }, context);
    return updated.ok === false ? card : updated.card ?? card;
  }

  function resultDocumentRecords(card, base, task) {
    let documentId = card.metadata?.resultDocument?.documentId;
    if (!documentId) return [];
    return [
      {
        type: 'decision',
        ...base,
        key: `result:${task.taskId}`,
        text: `The result of ${task.taskId} is delivered to document ${documentId}`,
        reason: 'result document of the row',
      },
    ];
  }

  function permissionReferences(board) {
    return [
      `board:${board.id}:mode:${board.mode ?? 'manual'}`,
      ...(owner ? [`tracker:${sourceId}:worker:${owner}`] : []),
    ];
  }

  function record(id, eventType, card, reason, records) {
    let result = orchestration.record({
      id,
      eventType,
      boardId: card.boardId,
      cardId: card.id,
      reason,
      records,
      actor: 'main',
    });
    orchestration.consolidatePending();
    return result;
  }

  /**
   * MAIN takes a claimed ready task: one intake record per task id, revision and claim.
   * @param {object} intake
   * @param {object} intake.task the tracker row task
   * @param {object} intake.card its board card
   * @param {number} intake.revision
   * @param {string|null} intake.fingerprint
   * @param {string|null} [intake.claimToken]
   * @param {{taskIds: string[], cardIdOf: (taskId: string) => string|null}} [intake.related]
   * @returns {{created: boolean}}
   */
  function ready({ task, card, revision, fingerprint, claimToken = null, related = { taskIds: [], cardIdOf: () => null } }) {
    orchestration.ensureMain();
    card = syncResultDocument(card, task);
    let board = service.ensureBoard(card.boardId);
    let column = board.columns?.find(item => item.id === card.columnId);
    let source = trackerSource(task, revision);
    let status = task.claimedStatus ?? task.status;
    let base = {
      taskId: task.taskId,
      revision,
      sources: [source],
      scope: 'main',
    };
    let identity = orchestration.stateGraph ? projectTabsFor(orchestration.stateGraph).resolveProjectIdentity(workOf(card)) : null;
    let dependencies = dependencyRecords(card, task.taskId, related);
    let { created } = record(journalEventId('intake', `${sourceId}:${task.taskId}:ready:${revision}:${claimToken ?? ''}`), 'intake', card, `MAIN took ${task.taskId} at revision ${revision}.`, [
      {
        type: 'intake',
        kind: 'ready',
        taskId: task.taskId,
        sourceId,
        rowKey: task.rowKey,
        revision,
        fingerprint,
        title: task.title,
        status,
      },
      {
        type: 'decision',
        ...base,
        key: `route:${task.taskId}`,
        text: `${task.taskId} runs as card ${card.id} on board ${board.id}, column ${column?.title ?? card.columnId}, project ${card.metadata?.mainRequest ? 'MAIN triage' : card.projectId ?? 'none'}`,
        reason: `the row status "${status}" is ready${claimToken ? ` and claim ${claimToken} won` : ''}`,
        permissions: permissionReferences(board),
      },
      {
        type: 'decision',
        ...base,
        key: `acceptance:${task.taskId}`,
        text: card.acceptanceCriteria?.length ? card.acceptanceCriteria.join('; ') : 'none stated',
        reason: 'acceptance criteria of the row',
      },
      {
        type: 'decision',
        ...base,
        key: `priority:${task.taskId}`,
        text: card.priority ?? 'normal',
        reason: 'priority of the row',
      },
      ...resultDocumentRecords(card, base, task),
      ...dependencies,
      ...(identity ? projectRecords(identity, base, task, card) : []),
    ]);
    if (created && identity) showAssignedProjects(`${sourceId}:${task.taskId}:${claimToken ?? ''}`, card, dependencies);
    completeEarlierLinks(card, task.taskId);
    return {
      created,
    };
  }

  // A question stays open: no card got the answer, a card below was not meant, or the answer settled nothing.
  function leavesOpen({ asked, received, waiting, keepsAsking = false }) {
    return (asked && !received) || waiting.length > 0 || keepsAsking;
  }

  // The card takes the change of the row and keeps asking.
  async function keepAsking(card, task, event, question) {
    let content = event.fingerprint ? cardContent(task, card) : null;
    syncResultDocument(card, task);
    if (content) {
      let applied = await service.applyInputRevision({
        cardId: card.id,
        revision: event.revision,
        fingerprint: event.fingerprint,
        changed: event.changed,
        ...content,
        question,
        reason: `Task input revision ${event.revision}; the question of the intake stays open.`,
      }, context);
      if (applied.ok === false) throw new Error(applied.reason ?? applied.error ?? 'revision refused');
    }
    return {
      note: `Update received by ${owner ?? 'MAIN'}. Still open: ${question.detail}`,
      stillOpen: true,
    };
  }

  // The board counts a paused run as stopped, but its worker may not have reached the checkpoint yet.
  async function stopPaused(card, reason) {
    let paused = service.getRunsForCard(card.id).filter(run => run.status === 'paused');
    if (!paused.length) return true;
    let writing = paused.filter(({ suspension }) => suspension && !suspension.reachedAt && !suspension.settledAt).flatMap(run => run.taskIds);
    let stopped = await service.controlWorkItem({
      cardId: card.id,
      action: 'cancel',
      reason,
      continues: true,
    }, context);
    if (stopped.ok === false) throw new Error(`Card ${card.id} was not stopped: ${stopped.reason ?? 'refused'}`);
    return !stopped.sideEffects.some(effect => effect.status === 'failed' && writing.includes(effect.taskId));
  }

  async function close(cardId, options) {
    let retired = await service.retireWorkItem({ cardId, ...options }, context);
    if (retired.ok === false) throw new Error(`Card ${cardId} was not closed: ${retired.reason ?? retired.error ?? 'refused'}`);
  }

  function isUndelivered(card, endedAt) {
    let { publication, releaseRecord, resolution } = card.metadata ?? {};
    return resolution?.status === 'cancelled' && resolution.at >= endedAt && publication?.commits?.length > 0 && !releaseRecord?.reconciled;
  }

  /**
   * End a task with every card below it. A refusal throws, and the event is delivered again until the whole tree is closed.
   * @param {string} cardId
   * @param {{ reason: string, resolution?: 'cancelled'|'completed' }} options
   * @returns {Promise<string>} what the receipt has to add
   */
  async function retire(cardId, options) {
    let unproven = [];
    for (let card of [service.getCard(cardId), ...service.cardsBelow(cardId)]) {
      if (!await stopPaused(card, options.reason)) unproven.push(card);
    }
    await close(cardId, options);
    // The board ends the open cards below too, but not again when that was interrupted.
    for (let card of service.cardsBelow(cardId, { open: true })) await close(card.id, { reason: 'The task above ended.' });
    let below = service.cardsBelow(cardId);
    // Only now: no card is open and no run is paused that a lifted pause could start again.
    for (let reason of new Set([service.getCard(cardId), ...below].flatMap(cardPauses))) resumeTree(service, cardId, reason, context);
    let endedAt = service.getCard(cardId).metadata.resolution?.at ?? Infinity;
    let undelivered = below.filter(card => isUndelivered(card, endedAt));
    return [
      ...(undelivered.length ? [` Committed but not delivered: ${undelivered.length} (${shortList(undelivered.map(shownTitle))}).`] : []),
      ...(unproven.length ? [` The end of a paused run is not confirmed: ${shortList(unproven.map(shownTitle))}.`] : []),
    ].join('');
  }

  // What MAIN does for each logical event; each returns the acknowledgement written to the row.
  let handlers = {
    async requirement_change(card, task, event) {
      let content = cardContent(task, card);
      // The row may show work in progress while a card below asks: the owner's text answers that question then.
      let asked = hasQuestion(card);
      // The intake asked for the project, and the row states it now or holds new input about it.
      let settled = asksIntakeQuestion(card);
      let answered = giveAnswer(card, task, {
        status: event.status,
        changed: event.changed,
        forCard: event.kind === 'owner_response',
        request: settled,
        intake: settled,
        replyId: `tracker:${event.key}`,
        revision: event.revision,
      });
      let onlyContext = event.kind === 'owner_response'
        && Boolean(event.changed?.length) && event.changed.every(name => contextFields.includes(name));
      let passedOn = answerNote(answered);
      syncResultDocument(card, task);
      let applied = await service.applyInputRevision({
        cardId: card.id,
        revision: event.revision,
        fingerprint: event.fingerprint,
        changed: event.changed,
        affectsWork: !onlyContext,
        // An edit that is no answer leaves the question of the card open.
        keepQuestion: asked && !answered.received && !settled,
        ...content,
        reason: `Task input revision ${event.revision} (${(event.changed ?? []).join(', ') || 'input'} changed).${passedOn}`,
      }, context);
      if (applied.ok === false) throw new Error(applied.reason ?? applied.error ?? 'revision refused');
      let outcome = {
        replan: 'the card is replanned',
        kept_running: 'the running stage continues, and the orchestrator decides how the change applies',
        updated: 'the card is updated',
      }[applied.outcome] ?? 'nothing to change';
      return {
        received: answered.received,
        stillOpen: leavesOpen(answered),
        note: `Revision ${event.revision}${answered.asked && !answered.received ? '' : ` acknowledged by ${owner ?? 'MAIN'}`}: ${outcome}.${passedOn}`,
        records: [
          {
            type: 'decision',
            key: `acceptance:${task.taskId}`,
            text: applied.card?.acceptanceCriteria?.length ? applied.card.acceptanceCriteria.join('; ') : 'none stated',
            reason: `revision ${event.revision} changed ${(event.changed ?? []).join(', ') || 'the input'}`,
            scope: 'main',
          },
          {
            type: 'decision',
            key: `revision:${task.taskId}`,
            text: `Work follows revision ${event.revision}: ${outcome}`,
            reason: 'requirement change',
            scope: 'main',
          },
        ],
      };
    },
    async priority(card, task, event) {
      await service.applyInputRevision({
        cardId: card.id,
        revision: event.revision,
        fingerprint: event.fingerprint,
        changed: event.changed,
        priority: cardContent(task).priority,
        affectsWork: false,
        reason: `Task priority changed (revision ${event.revision}).`,
      }, context);
      return {
        note: `Priority change acknowledged by ${owner ?? 'MAIN'}.`,
        records: [
          {
            type: 'decision',
            key: `priority:${task.taskId}`,
            text: cardContent(task).priority ?? 'normal',
            reason: `priority changed at revision ${event.revision}`,
            scope: 'main',
          },
        ],
      };
    },
    async owner_response(card, task, event) {
      // The event key tells two answers at one input revision apart and stays the same when a poll is repeated.
      let answered = event.fingerprint ? await handlers.requirement_change(card, task, event) : giveAnswer(card, task, {
        status: event.status,
        forCard: true,
        replyId: `tracker:${event.key}`,
        revision: event.revision,
      });
      if (!answered.received) {
        return {
          stillOpen: event.fingerprint ? answered.stillOpen : true,
          note: `Revision ${event.revision} holds no answer to the open question.`,
        };
      }
      return {
        stillOpen: event.fingerprint ? answered.stillOpen : leavesOpen(answered),
        note: `Response acknowledged by ${owner ?? 'MAIN'}.`,
        records: [
          {
            type: 'decision',
            key: `answer:${task.taskId}`,
            text: `The owner answered on row ${task.rowKey} (revision ${event.revision}): ${event.changed?.join(', ') || event.status}.`,
            reason: 'owner response in the tracker',
            scope: 'main',
          },
        ],
      };
    },
    async pause(card) {
      await pauseTree(service, card.id, TRACKER_PAUSE_REASON, context);
      return {
        note: `Paused by ${owner ?? 'MAIN'}; the running command finishes, then the stage is interrupted, and nothing new starts.`,
      };
    },
    async resume(card, task, event) {
      // A status change can arrive one poll before the edited project binding is applied.
      if (event.settling && card.metadata?.mainRequest) cardContent(task, card);
      let resumed = resumeTree(service, card.id, TRACKER_PAUSE_REASON, context);
      let question = Boolean(openQuestionOf(resumed, task));
      // An edit that is still settling carries the answer itself, and no status answers the question of the intake.
      let answered = event.settling || question ? {
        given: [],
        waiting: [],
        asked: question || showsQuestion(resumed),
        received: false,
      } : giveAnswer(resumed, task, {
        status: event.answersDecision ? event.status : null,
        forCard: needsAnswer(resumed),
        replyId: `tracker:${event.key}`,
        revision: event.revision,
      });
      return {
        stillOpen: leavesOpen(answered),
        note: `Resumed by ${owner ?? 'MAIN'}${answered.received ? '; the row answers the open question' : ''}.${answerNote(answered)}`,
      };
    },
    async cancellation(card) {
      let rest = await retire(card.id, { reason: 'Cancelled in the tracker.' });
      return {
        note: `Cancelled by ${owner ?? 'MAIN'}; the card is retired.${rest}`,
      };
    },
    async completion(card) {
      let rest = await retire(card.id, {
        reason: 'Marked done in the tracker.',
        resolution: 'completed',
      });
      return {
        note: `Completed in the tracker; closed by ${owner ?? 'MAIN'}.${rest}`,
      };
    },
    async reassignment(card, task, event) {
      await pauseTree(service, card.id, REASSIGNED_PAUSE_REASON, context);
      return {
        note: `Reassigned to ${event.assignee || 'someone else'}: ${owner ?? 'MAIN'} stops its work and then releases the task.`,
      };
    },
    async handoff_cancelled(card) {
      resumeTree(service, card.id, REASSIGNED_PAUSE_REASON, context);
      return {
        note: `Handoff cancelled: the task stays with ${owner ?? 'MAIN'} and continues.`,
      };
    },
    async handed_over(card, task, event) {
      let reason = `Handed over to ${event.assignee || 'someone else'}; the task ended there with status "${event.status}".`;
      let rest = await retire(card.id, {
        reason,
        resolution: event.isCancelled ? 'cancelled' : 'completed',
      });
      return {
        note: `${reason}${rest}`,
      };
    },
  };

  /**
   * Apply one logical tracker event to the task's card, once per event key.
   * @param {string} cardId
   * @param {object} task
   * @param {import('../tracker-queue/input-revision.js').TaskEvent} event
   * @returns {Promise<{note?: string, stillOpen?: boolean}>} `stillOpen`: the event left a question of the row open
   */
  async function apply(cardId, task, event) {
    let card = cardOrNull(cardId);
    if (!card) return {};
    let id = journalEventId('intake', `${sourceId}:${event.key}`);
    let applied = orchestration.journalEvent(id);
    if (applied) {
      return {
        note: applied.reason,
        stillOpen: Boolean(eventRecords(applied, 'intake')[0]?.stillOpen),
      };
    }
    let question = ['requirement_change', 'owner_response', 'priority'].includes(event.kind) ? openQuestionOf(card, task) : null;
    let handled = question ? await keepAsking(card, task, event, question) : await handlers[event.kind](card, task, event);
    let records = [
      {
        type: 'intake',
        kind: event.kind,
        taskId: task.taskId,
        sourceId,
        rowKey: task.rowKey,
        revision: event.revision,
        fingerprint: event.fingerprint ?? null,
        title: task.title,
        status: event.status ?? null,
        ...(handled.stillOpen ? { stillOpen: true } : {}),
      },
      ...(handled.records ?? []).map(item => ({
        ...item,
        taskId: task.taskId,
        revision: event.revision,
        sources: [trackerSource(task, event.revision)],
      })),
    ];
    record(id, 'intake', cardOrNull(cardId) ?? card, handled.note, records);
    return {
      note: handled.note,
      stillOpen: Boolean(handled.stillOpen),
    };
  }

  /**
   * The result was written back to the task's row.
   * @param {{taskId: string, sessionId: string|null, revision: number|null, state: string, output: string|null}} delivery
   */
  function delivered(delivery) {
    let card = delivery.sessionId ? cardOrNull(delivery.sessionId) : null;
    if (!card) return;
    record(journalEventId('delivery', `${sourceId}:${delivery.taskId}:${delivery.revision}:${delivery.state}`), 'delivery', card, `The ${delivery.state} result of ${delivery.taskId} revision ${delivery.revision} is on the tracker row.`, [
      {
        type: 'delivery',
        taskId: delivery.taskId,
        revision: delivery.revision,
        state: delivery.state,
        output: delivery.output,
      },
    ]);
  }

  /**
   * A task claimed again continues on its card: the pause of the tracker ends, and a revision the card has not
   * taken brings the row's current text and reopens a closed card. When that starts no run, a card that was closed,
   * waits for the owner's decision or for the acceptance of its result gets the owner's request as a reply, which wakes its orchestrator. Both are
   * applied once per revision and claim, so a restart before the dispatch is journaled repeats nothing.
   * @param {object} card
   * @param {object} task
   * @returns {Promise<{card: object, held: string|null}>} `held`: why a reopened card has not started yet
   */
  async function continueTask(card, task) {
    let content = task.revision > (card.metadata?.tracker?.revision ?? 0) ? cardContent(task, card) : null;
    let changedProject = content && card.metadata?.mainRequest
      && content.requestedProject !== card.metadata.requestedProject;
    let resume = () => {
      for (let reason of [REASSIGNED_PAUSE_REASON, TRACKER_PAUSE_REASON]) {
        card = resumeTree(service, card.id, reason, context);
      }
    };
    if (!changedProject) resume();
    card = syncResultDocument(cardOrNull(card.id) ?? card, task);
    let tracker = card.metadata?.tracker ?? {};
    let reviewed = Boolean(service.pendingResult(card));
    let closed = isClosed(card);
    let held = null;
    let question = closed ? null : openQuestionOf(card, task);
    if (content) {
      let applied = await service.applyInputRevision({
        cardId: card.id,
        revision: task.revision,
        fingerprint: task.fingerprint,
        affectsWork: closed || reviewed || tracker.fingerprint !== task.fingerprint,
        ...content,
        question,
        reason: `The tracker task was claimed again with status "${task.claimedStatus ?? task.status}" (revision ${task.revision}).`,
      }, context);
      if (applied.ok === false) throw new Error(applied.reason ?? applied.error ?? 'revision refused');
      card = cardOrNull(card.id) ?? applied.card;
      if (closed && isClosed(card)) throw new Error(`Card ${card.id} is closed and its board has no column to reopen it in.`);
      if (closed && applied.orchestration?.ok === false) held = applied.orchestration.reason ?? 'the board holds it';
    }
    if (changedProject) resume();
    if (question) return { card, held };
    let forCard = (held && !hasLiveRun(card)) || (task.asksToRun && (reviewed || needsAnswer(card)));
    if (forCard || task.asksToRun) {
      giveAnswer(card, task, {
        status: task.asksToRun ? task.claimedStatus ?? task.status : null,
        forCard,
        request: true,
        replyId: `tracker:${task.taskId}:claim:${task.claim?.token ?? task.revision}`,
        revision: task.revision,
      });
      card = cardOrNull(card.id) ?? card;
    }
    return {
      card,
      held,
    };
  }

  /**
   * What each poll of a running task does for its questions: an answer the row holds goes to a card whose own pause has
   * ended, and a new question is remembered with the input of the row it is shown on.
   * @param {object} card
   * @param {object} task
   * @param {object} [state]
   * @param {boolean} [state.settling] the owner still edits the row
   * @param {boolean} [state.asked] the row already showed a question before this poll
   */
  function followQuestions(card, task, { settling = false, asked = false } = {}) {
    if (!settling && !openQuestionOf(card, task)) {
      giveAnswer(card, task, {
        revision: task.revision ?? card.metadata?.tracker?.revision ?? 1,
      });
    }
    // Without any record an older build showed the question: the text being edited answers it once it has settled.
    if (!(settling && asked && !hasShownQuestions(card))) noteQuestions(card, task);
  }

  return {
    ready,
    apply,
    followQuestions,
    delivered,
    continueTask,
    closedKind,
    isClosed,
  };
}
