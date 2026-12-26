// Page-wide, memory-only state of the card decision reply. A parked inspector keeps its unsent text here by board
// and card, so the text returns only to the card it was written for. A reply in flight is recorded page-wide, so
// two inspectors never send the same answer twice.

/**
 * @param {string} boardId
 * @param {string} cardId
 */
function replyKey(boardId, cardId) {
  return `${boardId}\u0000${cardId}`;
}

/** @type {Map<string, string>} */
let unsentReplies = new Map();
/** @type {Set<string>} */
export const replyPending = new Set();

/**
 * @param {string} boardId
 * @param {string} cardId
 * @param {string} body
 */
export function storeUnsentReply(boardId, cardId, body) {
  if (!boardId || !cardId || !body) return;
  unsentReplies.set(replyKey(boardId, cardId), body);
}

/**
 * Reads and removes the unsent text of one card.
 * @returns {string}
 */
export function takeUnsentReply(boardId, cardId) {
  let key = replyKey(boardId, cardId);
  let body = unsentReplies.get(key) || '';
  unsentReplies.delete(key);
  return body;
}
