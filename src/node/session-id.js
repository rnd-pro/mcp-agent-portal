const SESSION_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

export const INVALID_SESSION_ID_MESSAGE = 'Invalid sessionId: expected 8 to 128 characters of letters, digits, "_" or "-", starting with a letter or digit. The chat keeps its current session.';

/**
 * Accepts a session id of 8 to 128 characters: letters, digits, `_` and `-`, starting with a letter or digit.
 * @param {unknown} value
 * @returns {string | null}
 */
export function validSessionId(value) {
  return typeof value === 'string' && SESSION_ID_SHAPE.test(value) ? value : null;
}

/**
 * The session a new turn of a chat goes on with. Every start takes it from here, and the packing of old conversations keeps it.
 * @param {{ sessionId?: string|null }|null|undefined} chat
 * @returns {string | null}
 */
export function savedSessionOf(chat) {
  return chat?.sessionId || null;
}

/**
 * @typedef {object} TaskSessionStateGraph
 * @property {(path: string) => any} get
 * @property {(chatId: string) => { pendingTaskId?: string|null }|null|undefined} readWorkingChat
 * @property {(chatId: string, sessionId: string) => unknown} updateChatSession
 */

/**
 * Gives a chat the session of its pending task. A session reported before the chat was linked to the task
 * is kept on the task record, so the link applies it. An older task never overwrites the chat's session.
 * @param {TaskSessionStateGraph} stateGraph
 * @param {string} taskId
 * @param {string} chatId
 */
export function applyTaskSessionToChat(stateGraph, taskId, chatId) {
  if (stateGraph.readWorkingChat(chatId)?.pendingTaskId !== taskId) return;
  let sessionId = validSessionId(stateGraph.get(`tasks/${taskId}`)?.sessionId);
  if (sessionId) stateGraph.updateChatSession(chatId, sessionId);
}
