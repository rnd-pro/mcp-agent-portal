import { compactRedacted, redactPayload } from '../chat-events/redaction.js';
import { scheduleUnrefTimer } from './task-record-purge.js';

const ROUTE_EVENT_TYPES = new Set(['route_refused', 'route_violation']);

/**
 * @param {object} target
 * @param {object} source
 * @param {string[]} keys
 */
function copyDefined(target, source, keys) {
  for (let key of keys) {
    if (source[key] !== undefined) target[key] = source[key];
  }
}

/**
 * Return the redacted event kept in the task's bounded replay history.
 * @param {Record<string, any>} data
 * @returns {Record<string, any>}
 */
export function taskEventSummary(data) {
  let summary = {
    type: data.type ?? 'unknown',
    ts: data.ts ?? data.timestamp ?? data.time ?? data.createdAt ?? Date.now(),
  };
  copyDefined(summary, data, [
    'id',
    'tool_id',
    'tool_use_id',
    'call_id',
    'durationMs',
    'elapsedMs',
    'duration_ms',
    'elapsed_ms',
    'startedAt',
    'completedAt',
  ]);
  if (data.toolCall?.id && summary.id === undefined) summary.id = data.toolCall.id;
  if (data.tool_call?.id && summary.id === undefined) summary.id = data.tool_call.id;
  if (data.part?.id && summary.id === undefined) summary.id = data.part.id;
  if (Number.isFinite(data.seq)) summary.seq = data.seq;
  if (data.role) summary.role = data.role;
  let name = data.name
    ?? data.tool_name
    ?? data.toolCall?.name
    ?? data.tool_call?.name
    ?? data.function?.name
    ?? data.part?.name
    ?? data.part?.tool;
  if (name) summary.name = name;
  if (data.content && typeof data.content === 'string') {
    summary.content = compactRedacted(data.content);
  }
  let args = data.arguments
    ?? data.parameters
    ?? data.input
    ?? data.toolCall?.arguments
    ?? data.tool_call?.arguments
    ?? data.part?.parameters
    ?? data.part?.state?.input;
  if (args) summary.arguments = redactPayload(args);
  if (data.output) summary.output = compactRedacted(data.output);
  if (data.status) summary.status = data.status;
  if (ROUTE_EVENT_TYPES.has(data.type)) {
    copyDefined(summary, data, [
      'reason',
      'requested',
      'actual',
      'stopped',
      'failed',
      'attempt',
    ]);
    if (data.message) summary.message = compactRedacted(data.message);
  }
  if (data.type === 'provider_fallback') {
    if (data.from) summary.from = data.from;
    if (data.to) summary.to = data.to;
    if (data.reason) summary.reason = data.reason;
    if (data.resourceGroup) summary.resourceGroup = data.resourceGroup;
    if (data.attempt) summary.attempt = data.attempt;
    if (data.total) summary.total = data.total;
  }
  return summary;
}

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
    ?? router._getStateGraph().readChatSnapshot(chatId)?.messages?.length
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
