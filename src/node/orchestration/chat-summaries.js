import { createProjectOrchestrators } from '../project-orchestrators.js';
import { taskHistory, taskPresentation } from './task-history.js';
import { agentState } from './chat-lifecycle.js';

/**
 * The HTTP list and the live sidebar must agree on aliases, work items and waiting reasons.
 * @param {Record<string, any>} sg
 * @param {Record<string, any>} proxyManager
 * @returns {Record<string, any>[]}
 */
export function chatSummaries(sg, proxyManager) {
  // A project orchestrator chat carries its state: waiting names the reason and the object.
  let inboxes = proxyManager?.workflowBoardService?.orchestration?.inboxes ?? null;
  let registry = createProjectOrchestrators({ stateGraph: sg });
  let history = taskHistory(sg);
  let aliases = new Map(registry.list().flatMap(record =>
    (record.previousChatIds ?? []).map(id => [id, record.chatId])));
  let mainId = sg.get('orchestrationMain')?.chatId;
  return sg.listChats().filter(chat => !aliases.has(chat.id)).map(chat => {
    if (aliases.has(chat.parentChatId)) chat = { ...chat, parentChatId: aliases.get(chat.parentChatId) };
    if (chat.id === mainId) return { ...chat, isMain: true };
    let record = registry.findByChat(chat.id);
    if (!record) {
      if (!chat.parentChatId) return chat;
      let workItemKey = history.cardOf(chat);
      if (!workItemKey) return chat;
      let card = sg.get(`workflowCards/${workItemKey}`);
      let state = agentState({
        running: Boolean(chat.pendingTaskId),
        paused: Boolean(card?.blockers?.length || card?.lifecycle === 'paused'),
        needsOwner: Boolean(card?.metadata?.awaitingHuman),
        done: Boolean(chat.archivedAt || chat.lastTaskStatus === 'done'),
      });
      return { ...chat, workItemKey, taskTitle: card && taskPresentation(card).title, agentState: state.state };
    }
    chat = { ...chat, previousChatIds: record.previousChatIds ?? [], workflowTasks: history.tasks(chat.id) };
    if (!inboxes || chat.pendingTaskId) return chat;
    let inbox = inboxes.state(record.key);
    if (inbox.status !== 'waiting') return { ...chat, agentState: inbox.status };
    let state = agentState({ waiting: { reason: inbox.reason, waitingFor: inbox.waitingFor } });
    return {
      ...chat,
      agentState: state.state,
      agentStateReason: [state.reason, ...(state.waitingFor ?? [])].filter(Boolean).join(': '),
    };
  });
}
