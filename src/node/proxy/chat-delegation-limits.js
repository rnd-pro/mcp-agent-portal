// Delegation limits of chat delegations (`modelRouting.delegation`, Agent Pool delegation-limits.js): a child
// chat deeper than maxDepth below its root chat, a chat with maxChildren delegated children already, and a
// delegation into the delegating chat itself or one of its ancestors (a cycle) are refused before any
// chat is created. Chats the workflow board runs for its cards are counted by the board's own per-root
// cap, not here.
import { delegationLimitsFor } from '../resource-policy/delegation-policy.js';

/**
 * @param {object} sg state graph
 * @param {string} chatId
 * @returns {string[]} the chat and its ancestors, nearest first
 */
function chatLineage(sg, chatId) {
  let lineage = [];
  let seen = new Set();
  let current = chatId;
  while (current && !seen.has(current)) {
    seen.add(current);
    lineage.push(current);
    let chat = sg.getChat?.(current) ?? sg.get?.(`chats/${current}`) ?? null;
    current = chat?.parentChatId ?? null;
  }
  return lineage;
}

function workflowChatIds(sg) {
  let cards = Object.values(sg.get?.('workflowCards') ?? {});
  return new Set(cards.map(card => card?.entityRefs?.chatId).filter(Boolean));
}

function delegatedChildren(sg, parentChatId) {
  if (typeof sg.listChats !== 'function') return 0;
  let boardChats = workflowChatIds(sg);
  return sg.listChats().filter(chat => chat.parentChatId === parentChatId && !boardChats.has(chat.id)).length;
}

/**
 * @param {object} sg state graph
 * @param {object} request
 * @param {string|null} request.parentChatId the delegating chat
 * @param {string|null} request.chatId an existing chat the work is sent to
 * @param {string|null} request.projectId
 * @param {import('../../../packages/agent-pool-mcp/src/runner/delegation-limits.js').DelegationLimits} [limits]
 * @returns {{reason: string, message: string, limit: string, value: number}|null}
 */
export function chatDelegationRefusal(sg, { parentChatId, chatId, projectId }, limits = delegationLimitsFor(projectId ?? null).limits) {
  if (!parentChatId) return null;
  let lineage = chatLineage(sg, parentChatId);
  if (chatId) {
    if (!lineage.includes(chatId)) return null;
    return {
      reason: 'delegation_cycle',
      limit: 'cycle',
      value: lineage.indexOf(chatId),
      message: `Chat ${parentChatId} cannot delegate to chat ${chatId}: it is the delegating chat or one of its parents, so the work would come back to itself.`,
    };
  }
  let depth = lineage.length;
  if (depth > limits.maxDepth) {
    return {
      reason: 'delegation_depth',
      limit: 'maxDepth',
      value: depth,
      message: `A child of chat ${parentChatId} would be ${depth} levels below its root chat; the delegation limit maxDepth is ${limits.maxDepth}.`,
    };
  }
  let children = delegatedChildren(sg, parentChatId);
  if (children >= limits.maxChildren) {
    return {
      reason: 'delegation_children',
      limit: 'maxChildren',
      value: children,
      message: `Chat ${parentChatId} already has ${children} delegated child chats; the delegation limit maxChildren is ${limits.maxChildren}.`,
    };
  }
  return null;
}
