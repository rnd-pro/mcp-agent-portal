// A personal chat whose saved conversation is gone. Agent Pool starts no other conversation by itself, and a person sits in
// front of this chat: the failure says what happened, and the next message goes on in a new conversation. The chats of MAIN,
// of a project orchestrator and of a card are not personal: their recovery decides.
import { missingConversationEvent } from '../chat-events/config-events.js';
import { savedSessionOf } from '../session-id.js';
import { isDirectChat } from '../workspace-lifecycle/conversations.js';

/** What the agent reads at the start of the new conversation. */
export const HISTORY_UNAVAILABLE_NOTICE = '[Session] The earlier messages of this chat are not available in this fresh session. '
  + 'If the message below depends on them, ask for the missing context before acting.';

/**
 * Remember that the conversation of a chat is gone, and tell the person.
 * @param {any} stateGraph
 * @param {string} chatId
 * @param {string} taskId
 * @param {{sessionId: string, evidence: string}} [resumeFailure] the evidence of the ended run
 */
export function noteMissingConversation(stateGraph, chatId, taskId, resumeFailure) {
  if (resumeFailure?.evidence !== 'missing_reported') return;
  if (savedSessionOf(stateGraph.readWorkingChat(chatId)) !== resumeFailure.sessionId || !isDirectChat(stateGraph, chatId)) return;
  stateGraph.updateChat(chatId, { missingSession: resumeFailure.sessionId });
  stateGraph.appendChatEvent(chatId, missingConversationEvent(taskId, { chatId }));
}

/**
 * @param {any} stateGraph
 * @param {string} chatId
 * @param {string} sessionId the conversation a start asks for
 * @returns {boolean}
 */
export function isMissingConversation(stateGraph, chatId, sessionId) {
  return stateGraph.readWorkingChat(chatId)?.missingSession === sessionId && isDirectChat(stateGraph, chatId);
}
