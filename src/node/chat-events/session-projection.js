import { createHash } from 'node:crypto';
import { redactPayload } from './redaction.js';
import { publicHistory } from './public-history.js';

/**
 * @param {unknown} value
 * @returns {string}
 */
export function checksum(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

// A streaming assistant draft lives only in the working copy. A running tool already has a
// durable call identity and can be completed out of order by a later result.
/**
 * @param {Record<string, any>} chat
 * @returns {Record<string, any>}
 */
export function settledChat(chat) {
  let { messages = [], ...meta } = chat;
  return { ...meta, messages: messages.filter(row => !(row.role === 'agent' && row.streaming)) };
}

function messageType(row) {
  if (row.role === 'user') return 'user/message';
  if (row.role === 'agent') return 'assistant/message';
  if (row.role === 'tool') return row.streaming ? 'tool/call' : 'tool/result';
  if (row.kind === 'approval') {
    return ['pending', 'requested', 'waiting'].includes(row.status) ? 'approval/request' : 'approval/result';
  }
  if (row.kind === 'model') return 'model/selected';
  if (row.kind === 'cancel') return 'turn/end';
  return 'chat/' + (row.type || row.role);
}

function metadataType(previous, meta) {
  if (!previous) return 'session/created';
  if (previous.provider !== meta.provider) return 'provider/changed';
  if (previous.sessionId !== meta.sessionId) return 'session/attached';
  if (previous.pendingTaskId !== meta.pendingTaskId && meta.pendingTaskId) return 'turn/start';
  return 'session/updated';
}

function verifyRedaction(row) {
  if (row.role !== 'tool') return;
  for (let field of ['input', 'result']) {
    let value = row[field];
    if (value != null && checksum(redactPayload(value, Infinity)) !== checksum(value)) {
      throw new Error('Unredacted tool data prevents journal promotion.');
    }
  }
}

/**
 * One atomic batch records only changed rows and the metadata checkpoint. A replacement refers
 * to the sequence that currently occupies the affected position, never to a UI array index.
 * @param {object} state
 * @param {object} chat
 * @param {object|null} receipt
 * @param {string|null} controlChange A committed change that does not replace transcript content.
 * @returns {Record<string, any>|null}
 */
export function journalBatch(state, chat, receipt = null, controlChange = null) {
  let { messages, ...meta } = settledChat(chat);
  let previous = state.chat?.messages ?? [];
  let events = [];
  let nextSeq = () => state.events.length + events.length + 1;
  let metadata = metadataType(state.chat, meta);
  let taskId = meta.pendingTaskId ?? state.chat?.pendingTaskId ?? state.lastRunId;
  let add = (type, payload = {}) => {
    let seq = nextSeq();
    let sourceKey = checksum([state.sessionId, state.hash, seq, type, payload]);
    events.push({ seq, sourceKey, type, ignorable: false, surfaceOp: 'append', ...payload });
  };
  if (metadata !== 'session/updated') add(metadata, { taskId });
  if (controlChange) add(controlChange, { ignorable: true });
  for (let [index, row] of messages.entries()) {
    if (index < previous.length && checksum(row) === checksum(previous[index])) continue;
    verifyRedaction(row);
    let replaced = state.positions[index];
    add(messageType(row), {
      index, row,
      ...(row.taskId ? { taskId: row.taskId } : {}),
      ...(row.requestId ? { requestId: row.requestId } : {}),
      ...(row.toolUseId ? { callId: row.toolUseId } : {}),
      ...(replaced ? { surfaceOp: { op: 'replace', startSeq: replaced, endSeq: replaced } } : {}),
      ignorable: row.role === 'thinking',
    });
  }
  for (let index = previous.length - 1; index >= messages.length; index--) {
    let seq = state.positions[index];
    add('chat/remove', { index, surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq } });
  }
  if (receipt?.kind === 'turn/end' && !events.some(event => event.type === 'turn/end')) {
    add('turn/end', { taskId: receipt.taskId, status: receipt.status });
  }
  if (!events.length) {
    let prior = { ...state.chat };
    delete prior.messages;
    if (!receipt && checksum({ ...meta, updatedAt: prior.updatedAt }) === checksum(prior)) return null;
    add(metadata, { ignorable: true });
  }
  let batch = { sessionId: state.sessionId, previous: state.hash, meta, events, receipt };
  return { ...batch, hash: checksum(batch) };
}

/**
 * Validate order and the entire transaction before adopting any effect.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} batch
 * @returns {Record<string, any>[]}
 */
export function applyBatch(state, batch) {
  let { hash, ...data } = batch;
  if (batch.previous !== state.hash || checksum(data) !== hash || batch.sessionId !== state.sessionId
    || !batch.events.length || batch.meta.id !== state.chatId) {
    throw new Error('Session journal checkpoint mismatch.');
  }
  let messages = [...(state.chat?.messages ?? [])];
  let positions = [...state.positions];
  let headers = [];
  for (let { row, index, ...event } of batch.events) {
    if (event.seq !== state.events.length + headers.length + 1) throw new Error('Session journal sequence gap.');
    if (index !== undefined) {
      if (index > messages.length || positions[index] !== event.surfaceOp?.startSeq) {
        throw new Error('Session replacement refers to a stale sequence.');
      }
      if (event.type === 'chat/remove') {
        messages.splice(index, 1);
        positions.splice(index, 1);
      } else {
        messages[index] = row;
        positions[index] = event.seq;
      }
    }
    if (event.type === 'turn/start') state.lastRunId = event.taskId;
    let status = event.type === 'turn/end' ? row?.status ?? event.status : null;
    if (event.taskId && ['done', 'completed', 'cancelled', 'error', 'failed'].includes(status)) {
      state.outcomes.set(event.taskId, state.outcomes.get(event.taskId) ?? status);
    }
    headers.push(publicHistory(event));
  }
  state.hash = hash;
  state.chat = { ...batch.meta, messages };
  state.positions = positions;
  for (let header of headers) state.events.push(header);
  if (batch.receipt) state.receipts.set(batch.receipt.requestId, { ...batch.receipt, seq: state.events.length });
  return headers;
}

function openApproval(messages) {
  let pending = new Map();
  for (let row of messages) {
    if (row.kind !== 'approval') continue;
    let approvalId = row.details?.approvalId ?? row.details?.toolUseId ?? row.key;
    if (messageType(row) === 'approval/result') pending.delete(approvalId);
    else pending.set(approvalId, { approvalId, toolName: row.details?.toolName, summary: row.summary });
  }
  return pending.values().next().value ?? null;
}

/**
 * The provider-native session id never leaves the server through this projection.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} graph
 * @returns {Record<string, any>}
 */
export function sessionControl(state, graph) {
  let chat = state.chat;
  let taskId = chat.pendingTaskId;
  let task = taskId && graph.get('tasks/' + taskId);
  let queue = chat.activeGoalId ? graph.listChatGoalQueue(chat.activeGoalId) ?? [] : [];
  let terminal = state.outcomes.get(taskId);
  let status = queue.length ? 'queued' : 'idle';
  if (taskId && !terminal) {
    status = task?.status === 'running' ? 'running' : task?.status === 'queued' ? 'queued' : 'unknown-provider-down';
  } else if (['error', 'failed'].includes(terminal ?? chat.lastTaskStatus)) status = 'failed';
  let lastJournalSeq = state.events.length;
  let control = publicHistory({
    version: lastJournalSeq, lastJournalSeq, status,
    activeRunId: taskId && !terminal ? taskId : null,
    activeModel: chat.model ?? null, providerProfileId: chat.resource_group ?? null,
    pendingApproval: openApproval(chat.messages),
    queue: queue.map(({ id, status, delivery }) => ({ id, status, delivery })),
    settled: Object.fromEntries([...state.outcomes].slice(-64)),
  });
  return { sessionId: state.sessionId, ...control };
}
