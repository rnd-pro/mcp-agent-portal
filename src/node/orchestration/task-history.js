import { orchestratorViewMessages } from '../../iso/orchestrator-views.js';
import { cardPauses } from './card-pause.js';

/**
 * @param {object} card
 * @returns {object}
 */
export function taskPresentation(card) {
  let tracker = card.metadata?.tracker;
  let number = tracker?.taskNumber || tracker?.rowKey;
  let prefix = /^\d+$/.test(String(number)) ? '#' + number + ' ' : '';
  let title = card.title || card.id;
  return {
    title: prefix && !title.startsWith(prefix) ? prefix + title : title,
    goalId: card.entityRefs?.goalId,
    paused: cardPauses(card).length > 0 || Boolean(card.blockers?.some(reason => /^Owner pause\b/i.test(String(reason)))),
  };
}

/**
 * @param {object} graph
 * @returns {object}
 */
export function taskHistory(graph) {
  let cards = graph.get('workflowCards') ?? {};
  let boards = graph.get('workflowBoards') ?? {};
  let runs = Object.values(graph.get('workflowRuns') ?? {});
  let byTask = new Map();
  let stages = new Map();
  let byChat = new Map();
  let byCard = new Map();
  for (let run of runs) {
    if (!run.cardId || run.status === 'recovery_detected') continue;
    for (let id of run.taskIds ?? []) byTask.set(id, run);
    let chatId = run.sessionChatId ?? run.chatId;
    if (!chatId) continue;
    if (!stages.has(run.cardId)) stages.set(run.cardId, []);
    stages.get(run.cardId).push({
      chatId, runId: run.id, startedAt: run.startedAt, status: run.status,
      stage: run.roleRouting?.stage ?? run.routing?.stage, role: run.roleRouting?.agent,
    });
    if (!byChat.has(chatId)) byChat.set(chatId, []);
    byChat.get(chatId).push(run);
    if (!byCard.has(run.cardId)) byCard.set(run.cardId, new Set());
    byCard.get(run.cardId).add(chatId);
  }
  let closed = card => boards[card.boardId]?.columns?.find(column => column.id === card.columnId)?.automation?.action === 'close';
  let records = Object.values(graph.get('projectOrchestrators') ?? {});
  let tasks = chatId => [...new Set([...(records.find(row => row.chatId === chatId)?.previousChatIds ?? []), chatId]
    .flatMap(id => byChat.get(id) ?? []).map(run => run.cardId))]
    .map(id => cards[id]).filter(Boolean)
    .map(card => ({ id: card.id, ...taskPresentation(card), archived: closed(card), stages: (stages.get(card.id) ?? []).sort((a, b) => a.startedAt - b.startedAt) }));
  let annotate = message => {
    let ids = new Set([...(message.cardIds ?? []), message.cardId, message.links?.cardId].filter(Boolean));
    for (let id of [...(message.taskIds ?? []), message.taskId, message.links?.taskId]) {
      let cardId = byTask.get(id)?.cardId ?? cards[id]?.id;
      if (cardId) ids.add(cardId);
    }
    return { ...message, cardIds: [...ids] };
  };
  let select = (chatId, messages, selection) => {
    let taskId = selection.startsWith('task:') ? selection.slice(5) : null;
    let activeTaskIds = tasks(chatId).filter(task => !task.archived).map(task => task.id);
    return orchestratorViewMessages(messages.map(annotate), {
      view: taskId ? 'task' : selection, taskId, activeTaskIds,
    }).map(item => item.message);
  };
  let cardOf = chat => {
    if (chat.workItemKey?.startsWith('consult:')) return byTask.get(chat.workItemKey.slice(8))?.cardId;
    if (chat.workItemKey) return chat.workItemKey;
    let ids = new Set((byChat.get(chat.id) ?? []).map(run => run.cardId));
    return ids.size === 1 ? [...ids][0] : null;
  };
  let participants = () => {
    let index = new Map();
    for (let chat of graph.listChats()) {
      if (!chat.parentChatId) continue;
      let id = cardOf(chat);
      if (!id) continue;
      if (!index.has(id)) index.set(id, []);
      index.get(id).push(chat);
    }
    return index;
  };
  return { byTask, byChat, byCard, tasks, closed, select, annotate, cardOf, participants };
}
