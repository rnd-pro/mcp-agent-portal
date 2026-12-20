import { createHash } from 'node:crypto';
import { taskHistory } from './task-history.js';

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 20);
}

/** A bounded read projection. Only the server registry can add earlier provider segments. */
export function chatWindow(graph, chatId, record, request) {
  let current = graph.readChatSnapshot(chatId);
  if (!current) return null;
  let { selection, before, limit, known, tool } = request;
  if (record && typeof selection !== 'string') selection = 'active';
  let sources = [...new Set([...(record?.previousChatIds ?? []), chatId])];
  let messages = [];
  for (let id of sources) {
    let segment = id === chatId ? current : graph.readChatSnapshot(id);
    if (!segment) continue;
    for (let [index, message] of (segment.messages ?? []).entries()) {
      messages.push(message.role === 'tool' ? { ...message, toolRef: [id, index] } : message);
    }
  }
  if (record && selection) messages = taskHistory(graph).select(chatId, messages, selection);
  else if (selection === 'main' && graph.get('orchestrationMain')?.chatId === chatId) {
    messages = messages.filter(message => !['system', 'tool', 'thinking'].includes(message.role)
      && (message.role !== 'event' || ['intake', 'stage_transition', 'needs_decision', 'card_wait', 'consultation', 'handoff', 'dependency'].includes(message.type)));
  }
  if (tool) {
    let message = messages.find(item => item.role === 'tool' && item.toolRef[0] === tool[0] && item.toolRef[1] === tool[1]);
    return message && digest(message) === tool[2] ? { tool: message } : null;
  }
  let total = messages.length;
  let end = Math.min(before ?? total, total);
  let size = Math.min(limit ?? 40, 100);
  let start = Math.max(0, end - size);
  let rows = messages.slice(start, end);
  let keys = rows.map(digest);
  let prior = new Set(Array.isArray(known) ? known.slice(-100) : []);
  let changes = [];
  for (let [index, row] of rows.entries()) {
    if (prior.has(keys[index])) continue;
    if (row.role === 'tool') {
      let { input, result, text, ...header } = row;
      delete header.resultSummary;
      row = { ...header, toolRef: [...row.toolRef, keys[index]], input: '…', result: row.streaming ? null : '…' };
    }
    changes.push([index, row]);
  }
  let { messages: history, ...meta } = current;
  if (meta.activeGoalId) meta.activeGoal = graph.getChatGoal(meta.activeGoalId);
  meta.messageCount = history?.length ?? 0;
  if (record) meta.messageCount = messages.length;
  let revision = digest([keys, total, start, meta]);
  if (request.revision === revision) return { unchanged: true };
  return { chatId, start, end, total, limit: size, hasBefore: start > 0, hasAfter: end < total,
    keys, changes, revision, meta };
}
