import { validKey } from '../iso/portal-view.js';
import { buildDevelopmentMap } from './proxy/orchestration-development-map.js';

const EVENT_FIELDS = [
  'id', 'type', 'name', 'tool', 'seq', 'ts', 'timestamp', 'status', 'success', 'role',
  'tool_id', 'tool_use_id', 'call_id', 'callId', 'toolCallId', 'startedAt', 'completedAt',
  'durationMs', 'elapsedMs', 'duration_ms', 'elapsed_ms',
];

/**
 * @param {Record<string, any>} event
 * @returns {Record<string, string|number|boolean>}
 */
export function processEvent(event) {
  let data = {};
  for (let key of EVENT_FIELDS) {
    let value = event?.[key];
    if (['string', 'number', 'boolean'].includes(typeof value)) data[key] = value;
  }
  return data;
}

function scopedRecords(graph, chatId) {
  let chats = graph.get('chats') ?? {};
  let root = Object.hasOwn(chats, chatId) && chats[chatId];
  if (!root) throw new Error('Process chat unavailable');
  let project = root.projectId || null;
  let allowed = new Map([[chatId, { ...root, id: chatId, parentChatId: null }]]);
  let children = new Map();
  for (let [id, chat] of Object.entries(chats)) {
    if (!chat?.parentChatId || (chat.projectId || null) !== project) continue;
    if (!children.has(chat.parentChatId)) children.set(chat.parentChatId, []);
    children.get(chat.parentChatId).push({ ...chat, id });
  }
  for (let id of allowed.keys()) {
    for (let child of children.get(id) || []) {
      if (!allowed.has(child.id)) allowed.set(child.id, child);
    }
  }

  let chosen = new Map();
  let candidates = new Map();
  for (let [id, task] of Object.entries(graph.get('tasks') ?? {})) {
    if (!task || (task.id && task.id !== id) || (task.projectId && task.projectId !== project)) continue;
    if (task.chatId && !allowed.has(task.chatId)) continue;
    if (allowed.has(task.chatId) || root.pendingTaskId === id) chosen.set(id, { ...task, id });
    let parent = task.parentId || task.parentTaskId;
    if (!parent) continue;
    if (!candidates.has(parent)) candidates.set(parent, []);
    candidates.get(parent).push({ ...task, id });
  }
  for (let id of chosen.keys()) {
    for (let child of candidates.get(id) || []) {
      if (!chosen.has(child.id)) chosen.set(child.id, child);
    }
  }

  let tasks = Object.fromEntries(chosen);
  for (let task of chosen.values()) {
    if (!chosen.has(task.parentId)) delete task.parentId;
    if (!chosen.has(task.parentTaskId)) delete task.parentTaskId;
    task.events = Array.isArray(task.events) ? task.events.map(processEvent) : [];
    task.prompt = Boolean(task.prompt);
    task.sessionId = Boolean(task.sessionId);
  }
  for (let chat of allowed.values()) {
    if (!chosen.has(chat.pendingTaskId)) chat.pendingTaskId = null;
    chat.sessionId = Boolean(chat.sessionId);
    delete chat.lastMessage;
    delete chat.messages;
    delete chat.consultationGrant;
  }
  return { chats: [...allowed.values()], tasks, taskId: allowed.get(chatId).pendingTaskId };
}

// Project a verified chat subtree from recorded state only. Never invoke a pool tool or
// read a transcript as a side effect of opening or resuming this view.
/**
 * @param {{graph: Record<string, any>, params: Record<string, any>, publish: Function, fail: Function}} source
 * @returns {() => void}
 */
export function processFeed({ graph, params, publish, fail }) {
  let { chatId } = params;
  if (params.view !== 'process' || !validKey(chatId) || Object.keys(params).length !== 2) {
    throw new Error('Invalid process view');
  }
  let previous;
  let active = true;

  function dispose() {
    active = false;
    graph.off('commit', update);
  }

  function update(change) {
    if (!active || (change && !change.ops.some(op => /^(tasks|chats)(\/|$)/.test(op.path)))) return;
    try {
      let { chats, tasks, taskId } = scopedRecords(graph, chatId);
      let signature = JSON.stringify([chats, tasks]);
      if (signature === previous) return;
      previous = signature;
      let sg = { listChats: () => chats, get: key => key === 'tasks' ? tasks : undefined };
      publish(buildDevelopmentMap({ sg, chatId, taskId }));
    } catch (error) {
      dispose();
      fail(error);
    }
  }

  graph.on('commit', update);
  update();
  return dispose;
}
