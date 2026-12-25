// Chat events: compact `role: 'event'` messages stored inline in `chat.messages`, so paging and position order
// keep working and chats written before events exist load unchanged. An event is either observed (reported by
// Claude Code, Agent Pool or the Portal about what happened) or configuration (what the Portal or Agent Pool
// set or requested for a run). Every event is redacted when it is built, carries a stable idempotency key, a
// per-chat sequence number, an id and a timestamp.
import { cleanCapacityWait } from '../../../packages/agent-pool-mcp/src/runner/capacity-wait.js';
import { compactRedacted, EVENT_SUMMARY_LIMIT } from './redaction.js';

/** @typedef {'observed'|'config'} ChatEventClass */

/**
 * @typedef {object} ChatEventInput
 * @property {string} key stable across replays of the same fact (`<taskId>|<source>:<id>`)
 * @property {ChatEventClass} class
 * @property {string} kind context, route, model, tool, subagent, consultation, delegation, compaction, resume,
 * wait, pause, cancel, approval, quota, retry, failure, stage, owner, memory
 * @property {string} type the event code a renderer translates
 * @property {string} source claude-code, agent-pool, portal, board or owner
 * @property {string|null} [taskId]
 * @property {string|null} [agent]
 * @property {string} [summary]
 * @property {Record<string, unknown>} [details]
 * @property {Record<string, string|null|undefined>} [links]
 * @property {string|null} [status]
 * @property {number} [ts]
 * @property {number} [updatedTs] when the reported change happened, if not now (the end of a wait)
 * @property {object|null} [capacityWait] a wait's record of reasons and readings
 */

const EVENT_CLASSES = new Set([
  'observed',
  'config',
]);
const LINK_KEYS = [
  'chatId',
  'parentChatId',
  'cardId',
  'runId',
  'taskId',
];
const DETAIL_TEXT_LIMIT = 300;
const DETAIL_LIST_LIMIT = 60;

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function detailValue(value) {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return compactRedacted(value, DETAIL_TEXT_LIMIT);
  if (Array.isArray(value)) {
    return value
      .slice(0, DETAIL_LIST_LIMIT)
      .map(item => typeof item === 'string' ? compactRedacted(item, 80) : compactRedacted(item, 120));
  }
  return compactRedacted(value, DETAIL_TEXT_LIMIT);
}

/**
 * @param {Record<string, unknown>|undefined} details
 * @returns {Record<string, unknown>}
 */
function cleanDetails(details) {
  let clean = {};
  for (let [key, value] of Object.entries(details ?? {})) {
    if (value === undefined) continue;
    clean[key] = detailValue(value);
  }
  return clean;
}

/**
 * @param {Record<string, string|null|undefined>|undefined} links
 */
function cleanLinks(links) {
  let clean = {};
  for (let key of LINK_KEYS) {
    if (typeof links?.[key] === 'string' && links[key]) clean[key] = links[key];
  }
  return Object.keys(clean).length ? clean : null;
}

/**
 * The last conversation message: events carry no text and never stand for the chat's latest turn.
 * @param {object[]} [messages]
 * @returns {object|null}
 */
export function lastConversationMessage(messages) {
  return (Array.isArray(messages) ? messages : []).findLast(message => message?.role !== 'event') ?? null;
}

/**
 * The number of conversation messages (events excluded): what a chat list shows as the chat's size.
 * @param {object[]} [messages]
 * @returns {number}
 */
export function conversationMessageCount(messages) {
  return (Array.isArray(messages) ? messages : []).filter(message => message?.role !== 'event').length;
}

/**
 * The stored form of an event, without its sequence, id and time.
 * @param {ChatEventInput} input
 */
export function chatEventMessage(input) {
  if (!input?.key || !input.kind || !input.type) throw new Error('A chat event needs a key, a kind and a type.');
  if (!EVENT_CLASSES.has(input.class)) throw new Error(`Unknown chat event class: ${input.class}`);
  let links = cleanLinks(input.links);
  let capacityWait = cleanCapacityWait(input.capacityWait);
  return {
    role: 'event',
    key: String(input.key),
    class: input.class,
    kind: String(input.kind),
    type: String(input.type),
    source: String(input.source || 'portal'),
    taskId: input.taskId ?? null,
    ...(input.agent ? { agent: String(input.agent) } : {}),
    summary: compactRedacted(input.summary ?? '', EVENT_SUMMARY_LIMIT),
    details: cleanDetails(input.details),
    ...(links ? { links } : {}),
    ...(capacityWait ? { capacityWait } : {}),
    ...(input.status ? { status: String(input.status) } : {}),
  };
}

/**
 * Append an event to a chat's messages, or skip it when its key is already stored. With `upsert`, a stored
 * event of the same key takes the new summary, status and the details the update reports (a null keeps the
 * stored value), and keeps its position, id, seq and time.
 * Mutates `chat` (messages, eventSeq).
 *
 * @param {{messages?: object[], eventSeq?: number}} chat
 * @param {ChatEventInput} input
 * @param {{upsert?: boolean, now?: number}} [options]
 * @returns {{message: object, created: boolean}|null} null when nothing changed
 */
export function storeChatEvent(chat, input, { upsert = false, now = Date.now() } = {}) {
  let event = chatEventMessage(input);
  let messages = Array.isArray(chat.messages) ? chat.messages : [];
  chat.messages = messages;
  let index = messages.findIndex(message => message?.role === 'event' && message.key === event.key);
  if (index >= 0) {
    if (!upsert) return null;
    let current = messages[index];
    // A later report may lack what an earlier one said (a sub-agent's type is reported when it starts).
    let details = { ...current.details };
    for (let [key, value] of Object.entries(event.details)) {
      if (value !== null || !(key in details)) details[key] = value;
    }
    let next = {
      ...current,
      summary: event.summary,
      details,
      ...(event.status ? { status: event.status } : {}),
      ...(event.links ? { links: event.links } : {}),
      ...(event.capacityWait ? { capacityWait: event.capacityWait } : {}),
    };
    if (JSON.stringify(next) === JSON.stringify(current)) return null;
    next.updatedTs = Number.isFinite(input.updatedTs) ? input.updatedTs : now;
    messages[index] = next;
    return {
      message: next,
      created: false,
    };
  }
  let lastSeq = Number.isFinite(chat.eventSeq)
    ? chat.eventSeq
    : messages.reduce((max, message) => Math.max(max, Number(message?.seq) || 0), 0);
  let seq = lastSeq + 1;
  chat.eventSeq = seq;
  let message = {
    ...event,
    id: `event-${seq}`,
    seq,
    ts: Number.isFinite(input.ts) ? input.ts : now,
    ...(Number.isFinite(input.updatedTs) ? { updatedTs: input.updatedTs } : {}),
  };
  messages.push(message);
  return {
    message,
    created: true,
  };
}

/**
 * A client's full message list merged with the stored one (`PUT /api/chats/messages`). A client may rename or
 * rewrite the messages it received, but it cannot drop or forge what the server wrote: stored events are kept
 * by key in their positions, client events with unknown keys are ignored, and stored run messages beyond the
 * client's (stale) list are kept after it.
 *
 * @param {object[]} stored
 * @param {object[]} incoming
 * @returns {object[]}
 */
export function mergeClientChatMessages(stored, incoming) {
  let server = Array.isArray(stored) ? stored : [];
  let client = (Array.isArray(incoming) ? incoming : []).filter(message => message?.role !== 'event');
  let merged = [];
  let clientIndex = 0;
  for (let message of server) {
    if (message?.role === 'event') {
      merged.push(message);
      continue;
    }
    if (clientIndex < client.length) {
      merged.push(client[clientIndex]);
      clientIndex += 1;
      continue;
    }
    if (message?.taskId) merged.push(message);
  }
  merged.push(...client.slice(clientIndex));
  return merged;
}
