import { normalizeWorkflowEscalationState, waitsForPerson } from '../../iso/workflow-board.js';
import { redactText } from '../chat-events/redaction.js';
import { cardPauses } from '../orchestration/card-pause.js';
import { isRunWorking } from '../workflow-run-end.js';
import {
  answerExcerpt, commitOutput, failureDetailOf, finishNotification, oneLine, ORCHESTRATOR_WAITS, singleCardProgress,
} from './board-report.js';
import { answerHint, childRunState, questionsWithNotice, questionWithOptions, waitingRollupReport, withChildQuestions } from './tracker-reports.js';
import { sentence } from '../run-answer-turns.js';
import { ownerWaiver } from './owner-waiver.js';
import { endingOf } from './review-stage.js';
import { formatTrackerDate } from './tracker-rows.js';

/** @typedef {Parameters<typeof ownerWaiver>[0]} RowTexts */
/** @typedef {import('../orchestration/owner-acceptance.js').AcceptanceGap} AcceptanceGap */

function columnTitle(column) {
  return column?.title ?? column?.id ?? 'Unknown column';
}

function upstreamName(card) {
  let number = card.metadata?.tracker?.taskNumber;
  return number ? `#${String(number).replace(/^#/, '')}` : card.title ?? card.id;
}

// A turn that could not start, with the time of the next try.
const START_WAITS = new Set(['start_failed', 'server_not_running']);

function upstreamOf(service, card) {
  return (card.dependsOn ?? [])
    .map(dep => service.orchestration.stateGraph.get(`workflowCards/${dep.cardId}`))
    .filter(Boolean);
}

function isOpenCard(service, card) {
  return boardOf(service, card)?.columns.find(column => column.id === card.columnId)?.automation?.action !== 'close';
}

// The cards a waiting card depends on, by task number or title. `limited`: a provider limit of one explains the wait.
function dependencyReason(service, targets = []) {
  let limited = false;
  let names = targets.map(id => {
    let item = service.orchestration.stateGraph.get(`workflowCards/${id}`);
    if (!item) return id;
    let waiting = service.cardWaiting(item.id);
    let limit = limitReason(waiting);
    limited ||= Boolean(limit);
    let state = limit ?? (waiting?.reason === 'paused' ? 'paused' : null);
    return state ? `${upstreamName(item)} (${state})` : upstreamName(item);
  });
  return {
    target: names.length ? `dependency on ${names.join(', ')}` : 'dependency',
    limited,
  };
}

function timeOf(dueAt) {
  let [day, time] = formatTrackerDate(dueAt, 'datetime').split(' ');
  return day === formatTrackerDate(Date.now(), 'date') ? time : `${day} ${time}`;
}

// A wait for a provider or a new start: the CLI is missing, the last start failed, or a limit, with the time the window
// resets or the board tries again.
function limitReason(waiting) {
  if (waiting?.cause === 'cli_missing') return waiting.message;
  if (START_WAITS.has(waiting?.cause)) return `${waiting.message}${waiting.dueAt ? ` Next try ${timeOf(waiting.dueAt)}` : ''}`;
  if (waiting?.reason !== 'capacity' || !['quota', 'cooldown'].includes(waiting.cause)) return null;
  let name = waiting.message?.match(/Provider "([\w-]+)"|([\w-]+) quota window/);
  let provider = (name && (name[1] ?? name[2])) || 'provider';
  let label = `${provider[0].toUpperCase()}${provider.slice(1)} limit`;
  if (!waiting.dueAt) return label;
  return `${label}, ${waiting.cause === 'quota' ? 'resets' : 'next try'} ${timeOf(waiting.dueAt)}`;
}

// Keep the full reason in the claim note even when the single-line stage is shortened.
function waitReason(service, card, column, waiting) {
  let { reason, cause, message, actor, nextAction, dueAt } = waiting;
  let label = limitReason(waiting) ?? (cause ? `${reason} (${cause})` : reason);
  let stage = columnTitle(column);
  if (reason === 'guard') return nextAction ? `${stage}: ${message}` : message ?? label;
  if (reason === 'dependency') {
    if (actor) return `${stage}: ${actor} — ${sentence(message)} ${nextAction}`;
    let { target, limited } = dependencyReason(service, waiting.targets);
    if (limited || target === 'dependency') return target;
    return `${sentence(message ? `${target} — ${message}` : target)} Board resumes ${stage} on upstream release.`;
  }
  if (reason === 'capacity' && cause !== 'cli_missing') {
    let owner = waiting.owner === 'orchestrator' ? 'Orchestrator' : 'Scheduler';
    return `${label}. ${owner} retries ${stage} when capacity is available.`;
  }
  if (reason === 'backoff' || reason === 'run_error') {
    let why = sentence(message ?? waiting.detail ?? label);
    if (actor) return `${stage}: ${why} ${nextAction}`;
    let returned = reason === 'backoff' && card.metadata?.escalation?.kind === 'rework';
    // A recovery is checked on each pass; its due time only bounds it.
    let when = reason === 'run_error' ? ` on reconciliation${dueAt ? `, due by ${timeOf(dueAt)}` : ''}`
      : dueAt ? ` at ${timeOf(dueAt)}` : returned ? '' : ' on reconciliation';
    return `${stage}: ${why} ${returned ? 'Orchestrator decides the next step' : 'Scheduler checks recovery'}${when}.`;
  }
  return label;
}

// Card metadata is free: only the normalized options are safe to show.
function optionLabels(escalation) {
  return (normalizeWorkflowEscalationState(escalation).lastEscalation?.options ?? []).map(option => option.label);
}

/**
 * What a card itself does or waits for, without the cards below it.
 * @param {ReturnType<typeof import('../workflow-board-service.js').createWorkflowBoardService>} service
 * @param {object} card
 * @param {object} column
 * @returns {{active: boolean, report: import('./tracker-reports.js').TrackerRunReport}}
 */
export function cardStatus(service, card, column) {
  let runs = service.getRunsForCard(card.id);
  let active = runs.some(run => isRunWorking(run, Date.now()));
  /** @type {import('./tracker-reports.js').TrackerRunReport} */
  let report = { state: 'running' };
  if (active) return { active, report };
  let waiting = service.cardWaiting(card.id, { hasActiveRun: active });
  // The person answered: nothing is asked until the board takes the reply.
  if (waiting?.wake?.humanReply) return { active, report };
  // The row reports the child cards themselves.
  if (waiting?.cause === 'child_cards') return { active, report };
  let needsDecision = waiting?.reason === 'run_error' && waiting.owner !== 'daemon';
  let inDecisionLane = column?.automation?.action === 'await_human' && waiting?.reason !== 'guard';
  if (inDecisionLane || waitsForPerson(waiting, card) || needsDecision) {
    let escalation = card.metadata?.escalation;
    let question = needsDecision ? waiting.detail ?? waiting.message
      : waiting?.reason === 'hold' ? `Approve the finished work in "${columnTitle(column)}", or say what to change.` : null;
    let reason = question ?? escalation?.lastEscalation?.detail ?? escalation?.detail ?? columnTitle(column);
    report = {
      state: 'waiting',
      kind: 'decision',
      reason,
      options: question ? [] : optionLabels(escalation),
      questions: [
        {
          key: `${card.id}:${runs.at(-1)?.id ?? ''}:${reason}`,
          text: reason,
        },
      ],
    };
  } else if (waiting) {
    report = {
      state: 'waiting',
      kind: waiting.cause === 'cli_missing' || START_WAITS.has(waiting.cause) ? waiting.cause : waiting.reason,
      // A dependency label may include another card's original provider error.
      reason: redactText(waitReason(service, card, column, waiting)),
    };
  }
  return { active, report };
}

function openAncestors(descendants, open) {
  let parents = new Map(descendants.map(card => [card.id, card.parentCardId]));
  let ancestors = new Set();
  for (let { card } of open) {
    let id = card.parentCardId;
    while (id && !ancestors.has(id)) {
      ancestors.add(id);
      id = parents.get(id);
    }
  }
  return ancestors;
}

function stagePriority(active, queued, passive, state) {
  if (active) return 0;
  if (passive) return 4;
  if (state !== 'able') return 3;
  return queued ? 1 : 2;
}

function childStatus(service, { card, column }, ancestors) {
  let { active, report } = cardStatus(service, card, column);
  let queued = card.lifecycle === 'queued' || card.lifecycle === 'admitting';
  let passive = ancestors.has(card.id) && !active && !queued && report.state === 'running';
  let paused = !active && report.kind !== 'decision' && cardPauses(card).length > 0;
  // A planned card that never started reports no wait of its own, but only its prerequisite can go on.
  let planned = !active && !queued && report.state === 'running' && upstreamOf(service, card).some(item => isOpenCard(service, item));
  let state = passive || paused || planned ? 'blocked' : childRunState(report);
  return {
    paused,
    id: card.id,
    title: card.title ?? card.id,
    active,
    state,
    priority: stagePriority(active, queued, passive, state),
    column,
    question: report.reason,
    options: report.options,
    questionKey: report.questions?.[0].key,
    guard: report.kind === 'guard' ? report : undefined,
    delay: ['dependency', 'capacity', 'backoff', 'run_error'].includes(report.kind)
      && report.reason !== 'dependency' ? `${redactText(card.title ?? card.id)}: ${report.reason}` : null,
    startWait: START_WAITS.has(report.kind) ? ` (${report.reason})` : '',
    missingCli: report.kind === 'cli_missing' ? report : undefined,
    atLimit: report.kind === 'guard' && card.metadata?.orchestratorBlock?.cause === 'root_convergence',
    held: column?.automation?.action === 'await_human' && card.metadata?.rootConvergenceBreached,
  };
}

function stageOf(report, column, child) {
  if (ORCHESTRATOR_WAITS.has(report.kind)) return `${columnTitle(column)}: waiting for the orchestrator`;
  if (report.state === 'waiting') {
    let texts = report.questions?.map(question => question.text) ?? [];
    if (!texts.some(text => text.includes('\n'))) return `Waiting: ${report.reason}`;
    // The options stay off the stage, which is one line for all questions.
    return `Waiting: ${[...texts.map(text => text.split('\n')[0]), ...(report.notice ? [report.notice] : [])].join('; ')}`;
  }
  if (!child) return columnTitle(column);
  if (!child.paused && child.delay) return child.delay;
  let suffix = child.paused ? ' (paused)' : child.startWait;
  return redactText(`${columnTitle(child.column)}: ${child.title}${suffix}`);
}

// A card can outlive its board: it then counts as open, and the row still reports the others.
function boardOf(service, card) {
  try {
    return service.ensureBoard(card.boardId);
  } catch {
    return null;
  }
}

function descendantStatus(service, card, board) {
  let descendants = service.descendantCardsOf(card.id);
  let boards = new Map([[board.id, board]]);
  let open = [];
  let rejectedChild;
  /** @type {Record<string, string>} */
  let replies = {};
  for (let child of [card, ...descendants]) {
    let reply = child.metadata?.humanAnswer?.commentId;
    if (reply) replies[child.id] = reply;
  }
  for (let child of descendants) {
    if (!boards.has(child.boardId)) boards.set(child.boardId, boardOf(service, child));
    let lane = boards.get(child.boardId)?.columns.find(item => item.id === child.columnId);
    if (lane?.automation?.action !== 'close') open.push({ card: child, column: lane });
    else if (lane.automation.closeKind === 'rejected') rejectedChild ??= child;
  }
  let ancestors = openAncestors(descendants, open);
  let children = open.map(item => childStatus(service, item, ancestors))
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  return { total: descendants.length, children, rejectedChild, replies };
}

function parentReport({ active, report }, children, closed) {
  if (!active && report.kind === 'decision') return withChildQuestions(report, children);
  // A card that waits for its stopped part cannot go on without the answer the part asks for.
  let stopped = !active && report.kind === 'dependency' && !children.some(child => child.active || child.state === 'able')
    && children.find(child => child.atLimit);
  if (stopped) return stopped.guard;
  let rollup = waitingRollupReport(children);
  // The question of a part comes before the wait of the card above: only the owner answers it.
  let asked = report.kind === 'dependency' && rollup?.kind === 'decision';
  if (!active && (report.kind === 'cli_missing' || asked)) return questionsWithNotice(report, children);
  if (active || (report.state === 'waiting' && report.kind !== 'guard')) return report;
  if (!rollup) {
    let stopped = !children.some(child => child.active) && children.find(child => child.missingCli);
    if (stopped) return questionsWithNotice(stopped.missingCli, children);
    if (report.kind === 'guard' && children.some(child => child.active)) return { state: 'running' };
    if (report.state === 'running' && children[0]?.delay && children[0].state === 'blocked') {
      return { state: 'waiting', kind: 'dependency', reason: children[0].delay };
    }
    return report;
  }
  let held = closed && children.find(child => child.held);
  return held ? { ...rollup, reason: questionWithOptions(held.question, held.options) } : rollup;
}

/**
 * @param {ReturnType<typeof import('../workflow-board-service.js').createWorkflowBoardService>} service
 * @param {object} card
 * @param {object} board
 * @param {object} column
 * @returns {{report?: import('./tracker-reports.js').TrackerRunReport, rejectedChild?: object}}
 */
export function boardProgress(service, card, board, column) {
  let { total, children, rejectedChild, replies } = descendantStatus(service, card, board);
  let closed = column?.automation?.action === 'close';
  if (closed && !children.length) return { rejectedChild };
  let own = cardStatus(service, card, column);
  let report = parentReport(own, children, closed);
  let askingChildren = children.filter(child => child.state === 'person').map(child => child.id).sort();
  let asking = own.report.kind === 'decision' || askingChildren.length ? [card.id, ...askingChildren] : [];
  // With several questions on the row, a new line that names no card goes to the card of the row.
  let hint = report.kind === 'decision' && askingChildren.length + Number(own.report.kind === 'decision') > 1
    ? { hint: answerHint(children.find(child => child.id === askingChildren[0]).title) } : {};
  let progress = total
    ? Math.min(99, Math.floor((total - children.length) * 100 / total))
    : singleCardProgress(board, column);
  let stage = oneLine(stageOf(report, column, children[0]));
  // An open card without a known wait counts as running, also while its next turn is only queued or its board is paused.
  let assumed = report.state === 'running' && !own.active && !children.some(child => child.active) ? { assumed: true } : {};
  return { report: { ...report, ...assumed, ...hint, progress, stage, asking, replies } };
}

// The receipt for an input revision announces an answer; it is none itself, so a result does not repeat it.
function resultAnswer(card) {
  let answer = card.metadata?.ownerAnswer;
  return answer && !answer.key.startsWith('receipt-') ? { answer: { key: answer.key, text: answer.text } } : {};
}

/**
 * Whether nothing is left to do or to accept on a card or below it.
 * @param {ReturnType<typeof import('../workflow-board-service.js').createWorkflowBoardService>} service
 * @param {Record<string, any>} card
 * @returns {boolean}
 */
export function cardRests(service, card) {
  let board = service.ensureBoard(card.boardId);
  let column = board.columns?.find(item => item.id === card.columnId);
  return !boardProgress(service, card, board, column).report && !service.pendingResult(card)
    && ![card, ...service.descendantCardsOf(card.id)].some(item => cardStatus(service, item, column).active);
}

/**
 * @param {ReturnType<typeof import('../workflow-board-service.js').createWorkflowBoardService>} service
 * @param {Record<string, any>} card
 * @param {RowTexts} rowTexts
 * @returns {AcceptanceGap|null} why a finished result waits for the owner; null when it needs no separate acceptance
 */
export function acceptanceGap(service, card, rowTexts) {
  let { sentence, problem } = ownerWaiver(rowTexts);
  return sentence ? service.ownerAcceptance(card) : {
    reason: problem ?? 'the row does not say that no owner acceptance is required',
  };
}

/**
 * What a tracker row says about the card that does its work: the progress while it is open, then the result.
 * @param {ReturnType<typeof import('../workflow-board-service.js').createWorkflowBoardService>} service
 * @param {Record<string, any>} card
 * @param {RowTexts|null} [rowTexts] without them the result waits for the owner
 * @param {number} [turnWaitedMs] how long the row already waits for an open turn beside a finished result
 * @returns {import('./tracker-reports.js').TrackerRunReport}
 */
export function cardReport(service, card, rowTexts = null, turnWaitedMs = 0) {
  let board = service.ensureBoard(card.boardId);
  let column = board.columns?.find(item => item.id === card.columnId);
  let pending = service.pendingResult(card);
  if (pending) {
    let { sentence: waiver, problem } = ownerWaiver(rowTexts ?? { stating: [] });
    let gap = waiver ? service.ownerAcceptance(card) : null;
    if (gap?.waitMs > turnWaitedMs) {
      return {
        state: 'running',
        openTurn: true,
        progress: 99,
        stage: oneLine(redactText(`Waiting: ${gap.reason}`)),
        ...resultAnswer(card),
      };
    }
    let delivery = service.trackerDelivery(card);
    let left = waiver ? gap?.reason ?? null : problem;
    return {
      state: 'done',
      ...(waiver && left === null ? { accepted: true } : {}),
      revision: card.metadata?.tracker?.revision ?? null,
      output: `Board ${board.id}, card ${card.id} (${columnTitle(column)}), ${endingOf(waiver, left)}\n\n${pending.summary}`,
      ...(delivery ? { commitId: delivery.noCommit ? '' : delivery.commits.join(', ') } : {}),
      ...resultAnswer(card),
    };
  }
  let { report, rejectedChild } = boardProgress(service, card, board, column);
  if (report) {
    let answer = card.metadata?.ownerAnswer;
    return answer ? { ...report, answer: { key: answer.key, text: answer.text } } : report;
  }
  let failed = column.automation.closeKind === 'rejected' || Boolean(rejectedChild);
  let published = commitOutput(card);
  let failureDetail = failed ? failureDetailOf(card, rejectedChild) : '';
  let failureReason = failureDetail ? oneLine(failureDetail) || null : null;
  let failureNotice = failureDetail ? `Failed: ${failureDetail}` : null;
  // The answer stays in the Portal chat of the card's last completed execution (P6).
  let answerChatId = service.getRunsForCard(card.id)
    .filter(run => run.status === 'completed' && (run.roleRouting?.stage ?? run.routing?.stage) === 'execute' && run.chatId)
    .at(-1)?.chatId ?? card.entityRefs?.chatId ?? null;
  let decision = !failed && answerChatId && card.metadata?.commitDecision && service.trackerDelivery(card)
    ? card.metadata.commitDecision : null;
  let excerpt = answerExcerpt(answerChatId, decision);
  let header = `Board ${board.id}, card ${card.id} (${column.title ?? column.id})${published}${answerChatId ? `; answer in chat ${answerChatId}` : ''}`;
  return {
    state: failed ? 'failed' : 'done',
    revision: card.metadata?.tracker?.revision ?? null,
    output: excerpt ? `${header}\n\n${excerpt}` : header,
    ...(failureReason ? { reason: failureReason } : {}),
    ...finishNotification(card, failureNotice),
    ...resultAnswer(card),
  };
}
