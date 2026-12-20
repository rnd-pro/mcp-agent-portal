import { extractChatTitleFromAgentText } from '../../../packages/symbiote-ui/chat/chat-title.js';
import { checksum } from './session-projection.js';

function reject(message, status = 409) {
  throw Object.assign(new Error(message), { status });
}

/**
 * The only client-authored content is a user prompt. Generated titles are extracted from the
 * stored answer on the server. A lost acknowledgement can be read without applying the edit again.
 * @param {object} state
 * @param {object} command
 * @param {string} identity verified by the request transport
 * @param {boolean} archived
 * @returns {{result?: Record<string, any>, chat?: Record<string, any>, receipt?: Record<string, any>}}
 */
export function prepareChatCommand(state, command, identity, archived) {
  let { sessionId, requestId, kind, expectedSeq, text } = command;
  if (!state) reject('Chat not found.', 404);
  if (sessionId !== state.sessionId) reject('Chat session changed.');
  if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(requestId)) reject('Invalid request id.', 400);
  let signature = checksum([identity, sessionId, kind, text, expectedSeq, command.restartTaskId]);
  let scope = checksum(identity);
  let prior = state.receipts.get(requestId);
  if (prior) {
    if (prior.scope !== scope || (!command.lookup && signature !== prior.signature)) reject('Request identity conflict.');
    return { result: { ok: true, sessionId, requestId, seq: prior.seq, replayed: true } };
  }
  if (command.lookup) reject('Command not recorded.', 404);
  if (archived) reject('Archived chats cannot be edited.');
  if (expectedSeq !== state.events.length) reject('Chat changed. Refresh the visible history before editing.');
  let chat = structuredClone(state.chat);
  let now = Date.now();
  if (kind === 'user/message') {
    if ((chat.pendingTaskId ?? null) !== (command.restartTaskId ?? null)) reject('Chat activity changed.');
    if (typeof text !== 'string' || !text.trim()) reject('A non-empty prompt is required.', 400);
    chat.messages.push({ role: 'user', text, requestId, ts: now });
  } else if (kind === 'chat/title') {
    let message = chat.messages.findLast(row => row.role === 'agent' && row.text && !row.streaming);
    let parsed = extractChatTitleFromAgentText(message?.text);
    if (!parsed.title || !parsed.changed) reject('No generated title found for this revision.');
    chat.name = parsed.title;
    message.text = parsed.text;
  } else reject('Unsupported history command.', 400);
  chat.updatedAt = now;
  return { chat, receipt: { kind, requestId, signature, scope } };
}
