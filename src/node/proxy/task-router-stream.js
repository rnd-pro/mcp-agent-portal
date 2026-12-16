import { scheduleUnrefTimer } from './task-record-purge.js';

/**
 * Builds the metadata of a streamed delta for a task: its phase, the chat's message count and the last tool or
 * thinking status.
 * @param {object} router
 * @param {string} chatId
 * @param {string} taskId
 * @returns {{ chatId: string, taskId: string, phase: string, messageCount: number, lastToolName: string|null, thinkingStatus: string|null }}
 */
export function streamMetaDelta(router, chatId, taskId) {
  let state = router._streamState.get(taskId) || { phase: 'thinking' };
  let messageCount = router._getStateGraph().get(`chats/${chatId}`)?.messageCount
    ?? router._getStateGraph().getChat(chatId)?.messages?.length
    ?? 0;
  return {
    chatId,
    taskId,
    phase: state.phase,
    messageCount,
    lastToolName: state.lastToolName ?? null,
    thinkingStatus: state.thinkingStatus ?? null,
  };
}

/**
 * @param {object} router
 * @param {string} taskId
 * @returns {string|null} id of the chat whose pending task is taskId, or null
 */
export function findChatForTask(router, taskId) {
  let sg = router._getStateGraph();
  let chats = sg.listChats();
  for (let chat of chats) {
    if (chat.pendingTaskId === taskId) {
      return chat.id;
    }
  }
  return null;
}

/**
 * Routes the notifications cached for a task: streaming ones at once, terminal ones after a short delay so the UI
 * shows intermediate events first.
 * @param {object} router
 * @param {string} taskId
 * @param {(type: string) => boolean} isTerminalTaskNotificationType
 * @returns {void}
 */
export function replayTaskNotifications(router, taskId, isTerminalTaskNotificationType) {
  let cached = router.pendingNotifications.get(taskId);
  if (cached && cached.length > 0) {
    // Separate terminal notifications from streaming events
    let streamingNotes = [];
    let terminalNotes = [];
    for (let note of cached) {
      let type = note.params?.type;
      if (isTerminalTaskNotificationType(type)) {
        terminalNotes.push(note);
      } else {
        streamingNotes.push(note);
      }
    }

    // Replay streaming events immediately
    for (let note of streamingNotes) {
      router.route(note);
    }

    // Delay terminal notifications so UI can process intermediate events first
    if (terminalNotes.length > 0) {
      scheduleUnrefTimer(() => {
        for (let note of terminalNotes) {
          router.route(note);
        }
      }, 200);
    }

    router.pendingNotifications.delete(taskId);
  }
}
