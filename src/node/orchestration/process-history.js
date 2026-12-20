import { taskHistory, taskPresentation } from './task-history.js';

/**
 * @param {object} graph
 * @param {{projectId?: string, cardId?: string}} scope
 * @returns {object}
 */
export function processHistory(graph, { projectId, cardId } = {}) {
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
  let waiting = new Map();
  for (let inbox of Object.values(graph.get('orchestratorInboxes') ?? {})) {
    for (let id of inbox.waiting?.waitingFor ?? []) waiting.set(id, inbox.waiting);
  }
  return {
    runs, events, at: Date.now(),
    cards: cards.map(card => ({
      id: card.id, ...taskPresentation(card), projectId: card.projectId, parentCardId: card.parentCardId,
      waiting: waiting.get(card.id), closed: history.closed(card), createdAt: card.createdAt, updatedAt: card.updatedAt,
      blocked: Boolean(card.blockers?.length), needsOwner: Boolean(card.metadata?.awaitingHuman),
      dependsOn: card.dependsOn ?? [],
    })),
  };
}
