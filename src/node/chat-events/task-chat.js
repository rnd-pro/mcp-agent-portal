// Events a Portal tool observes for an agent run outside the run's stream (a consultation answer, a Team Memory
// write). The chat is the one of the run's server-verified task, never one an agent names in its arguments, so
// an event cannot reach another chat or project.

/**
 * The chat of a running task: the chat socket's task map, else the chat that waits for the task.
 * @param {object|null} proxyManager
 * @param {object} stateGraph
 * @param {string|null} taskId
 * @returns {string|null}
 */
export function chatOfTask(proxyManager, stateGraph, taskId) {
  if (!taskId) return null;
  let mapped = proxyManager?.chatWsServer?.taskChatMap?.get?.(taskId) ?? null;
  if (mapped && stateGraph.readChatSnapshot(mapped)) return mapped;
  return stateGraph.listChats().find(chat => chat.pendingTaskId === taskId)?.id ?? null;
}

/**
 * Store an event in a task's chat and tell the open views that the chat changed.
 * @param {object|null} proxyManager
 * @param {object} stateGraph
 * @param {string} chatId
 * @param {import('./chat-event.js').ChatEventInput} event
 * @returns {object|null} the stored event, null when nothing changed
 */
export function appendTaskChatEvent(proxyManager, stateGraph, chatId, event) {
  let stored = stateGraph.appendChatEvent(chatId, event);
  if (stored) {
    proxyManager?.broadcastMonitor?.({
      jsonrpc: '2.0',
      method: 'patch',
      params: {
        path: 'chats.updated',
        value: chatId,
      },
    });
  }
  return stored;
}

/**
 * The installation's state graph, loaded when a recorder runs without one.
 * @param {object|null|undefined} stateGraph
 */
export async function stateGraphOf(stateGraph) {
  if (stateGraph) return stateGraph;
  let { getStateGraph } = await import('../state-graph.js');
  return getStateGraph();
}
