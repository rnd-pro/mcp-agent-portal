import { delegationEvent } from '../chat-events/config-events.js';
import { createPortalTransactionKey, extractPortalProjectTransactions } from '../project-transactions.js';

/**
 * The parent chat's link to this child chat takes the child's run status.
 * @param {object} router
 * @param {object} chat
 * @param {string} status
 * @returns {void}
 */
export function updateDelegationLink(router, chat, status) {
  if (!chat?.parentChatId) return;
  let sg = router._getStateGraph();
  let event = delegationEvent({
    id: chat.id,
    name: chat.name,
    agent: chat.agent ?? null,
    parentChatId: chat.parentChatId,
  }, status);
  let linked = sg.readChatSnapshot(chat.parentChatId)?.messages?.some(message => message?.role === 'event' && message.key === event.key);
  if (linked) sg.appendChatEvent(chat.parentChatId, event, { upsert: true });
}

/**
 * Stores the project transactions a finished task's text or parsed result carries, once per transaction key, and
 * broadcasts each stored one.
 * @param {object} router
 * @param {object} chat
 * @param {string} taskId
 * @param {string} text
 * @param {unknown} parsedResult
 * @returns {void}
 */
export function persistProjectTransactions(router, chat, taskId, text, parsedResult) {
  let projectId = chat.projectId || null;
  let applied = new Set(
    (chat.projectTransactions || []).map((transaction) => createPortalTransactionKey(projectId, transaction)),
  );
  let { accepted, rejected } = extractPortalProjectTransactions({
    text,
    parsedResult,
    projectId,
    applied,
  });

  for (let rejection of rejected) {
    console.warn('[TaskRouter] Rejected project transaction:', rejection);
  }

  let saved = router._getStateGraph().appendChatProjectTransactions(chat.id, accepted);
  if (saved.length === 0) return;

  for (let transaction of saved) {
    router.mcpProxy.chatWsServer?.broadcastTaskEvent(taskId, 'chat.projectTransaction', {
      taskId,
      chatId: chat.id,
      projectId,
      transaction,
    });
  }
}
