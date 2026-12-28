import { compactRedacted } from '../chat-events/redaction.js';
import { taskHistory, taskPresentation } from './task-history.js';

function waitDetails(wait, card, runs) {
  if (!wait) return {};
  let guard = wait.reason === 'guard' ? card.metadata?.orchestratorBlock : null;
  let run = runs.get(guard?.runId);
  let detail = wait.message ?? (wait.reason === 'run_error' ? wait.detail : null);
  let message = typeof detail === 'string' ? detail : '';
  let suffix = wait.actor && wait.nextAction ? ` ${wait.actor}: ${wait.nextAction}` : '';
  if (suffix && message.endsWith(suffix)) message = message.slice(0, -suffix.length);
  return {
    ...(message ? { message: compactRedacted(message, 320) } : {}),
    ...(typeof wait.nextAction === 'string' ? { nextAction: compactRedacted(wait.nextAction, 240) } : {}),
    ...(run?.cardId === card.id ? { runId: run.id } : {}),
    ...(Number.isFinite(wait.dueAt) ? { dueAt: wait.dueAt } : {}),
  };
}

/**
 * @param {object} graph
 * @param {{projectId?: string, cardId?: string, cardWaiting?: Function}} scope
 * @returns {object}
 */
export function processHistory(graph, { projectId, cardId, cardWaiting } = {}) {
  let history = taskHistory(graph);
  let projects = new Map(Object.values(graph.get('projectOrchestrators') ?? {})
    .filter(record => record.projectId).flatMap(record =>
      [record.chatId, ...(record.previousChatIds ?? [])].map(id => [id, record.projectId])));
  let cards = Object.values(graph.get('workflowCards') ?? {})
    .map(card => {
      if (card.projectId) return card;
      let linked = new Set(Array.from(history.byCard.get(card.id) ?? [], id => projects.get(id)).filter(Boolean));
      return linked.size === 1 ? { ...card, projectId: linked.values().next().value } : card;
    })
    .filter(card => (!projectId || projectId === card.projectId) && (!cardId || card.id === cardId));
  let allowed = new Set(cards.map(card => card.id));
  let runs = [];
  let byId = new Map();
  for (let run of Object.values(graph.get('workflowRuns') ?? {})) {
    if (!allowed.has(run.cardId) || !run.startedAt) continue;
    let row = {
      id: run.id, cardId: run.cardId, chatId: run.sessionChatId ?? run.chatId,
      stage: run.roleRouting?.stage ?? run.routing?.stage, role: run.roleRouting?.agent ?? run.routing?.role,
      start: run.startedAt, end: run.completedAt ?? (['clear', 'recovery_detected'].includes(run.status) ? run.startedAt : null),
      status: run.status, inputRevision: run.inputRevision, recordedAt: run.updatedAt,
      launch: run.launch, admissionId: run.admissionId, transitionId: run.transitionId,
      recoveryFor: run.recoveryFor, recoveryDecision: run.recoveryDecision,
      model: run.routing?.model, effort: run.effortCheck?.effective ?? run.routing?.reasoningEffort,
      usage: run.usage, events: [],
    };
    runs.push(row);
    byId.set(run.id, row);
  }
  let events = [];
  if (cardId && allowed.has(cardId)) {
    let chats = new Set(history.byCard.get(cardId));
    for (let chat of history.participants().get(cardId) ?? []) chats.add(chat.id);
    for (let chatId of chats) {
      let chat = graph.readChatSnapshot ? graph.readChatSnapshot(chatId) : graph.getChat(chatId);
      let messages = chat?.messages ?? [];
      for (let [index, message] of messages.entries()) {
        let run = byId.get(history.byTask.get(message.taskId)?.id);
        let type = message.role === 'tool' ? 'tool' : message.type;
        if (!Number.isFinite(message.ts)) continue;
        if (run && run.chatId === chatId && run.messageIndex == null) run.messageIndex = index;
        if (!type || (!run && !history.annotate(message).cardIds.includes(cardId))) continue;
        let event = { ts: message.ts, type, chatId, messageIndex: index,
          name: type === 'tool' ? message.name : type, status: message.status, end: message.resultTs };
        if (run && run.chatId === chatId) run.events.push(event);
        else events.push(event);
      }
    }
  }
  // Only a confirmed receipt identifies an in-flight delivery. The answer itself stays on the card.
  for (let card of cards) {
    if (!Array.isArray(card.metadata?.returns)) continue;
    for (let receipt of card.metadata.returns) {
      let run = byId.get(receipt?.deliveredToRunId);
      if (!run || run.cardId !== card.id || typeof receipt?.eventId !== 'string' || !Number.isFinite(receipt.consumedAt)) continue;
      run.events.push({ ts: receipt.consumedAt, type: 'live_wake', name: compactRedacted(receipt.eventId, 120) });
    }
  }
  // Inbox targets name upstream work, not the card that is waiting.
  let queue = new Map(Object.values(graph.get('workflowQueueEntries') ?? {}).map(entry => [entry.cardId, entry]));
  let waitOf = card => {
    if (history.closed(card)) return null;
    let wait = cardWaiting?.(card.id);
    let entry = card.lifecycle === 'queued' ? queue.get(card.id) : null;
    if (!wait && !entry) return null;
    return {
      reason: wait?.reason ?? 'queued', cause: wait?.cause, since: wait?.since ?? entry?.enqueuedAt,
      owner: wait?.actor ?? wait?.owner, wakeOn: wait?.wakeOn,
      ...waitDetails(wait, card, byId),
      launch: entry?.launch, admissionId: entry?.admissionId,
    };
  };
  return {
    runs, events, at: Date.now(),
    cards: cards.map(card => {
      let waiting = waitOf(card);
      let display = taskPresentation(card);
      return {
        id: card.id, ...display, projectId: card.projectId, parentCardId: card.parentCardId,
        waiting, closed: history.closed(card), createdAt: card.createdAt, updatedAt: card.updatedAt,
        paused: display.paused || waiting?.reason === 'paused',
        blocked: Boolean(card.blockers?.length), needsOwner: Boolean(card.metadata?.awaitingHuman),
        dependsOn: card.dependsOn ?? [],
      };
    }),
  };
}
